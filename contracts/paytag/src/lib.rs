#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env, String,
    Vec,
};

const DAY_IN_LEDGERS: u32 = 17_280;
const INSTANCE_LIFETIME_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const INSTANCE_BUMP_AMOUNT: u32 = 30 * DAY_IN_LEDGERS;
const PERSISTENT_LIFETIME_THRESHOLD: u32 = 15 * DAY_IN_LEDGERS;
const PERSISTENT_BUMP_AMOUNT: u32 = 60 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvalidAmount = 1,
    InvoiceAlreadyExists = 2,
    InvoiceNotFound = 3,
    DuplicateEvent = 4,
    RefundExceedsPaid = 5,
    InsufficientWithdrawableBalance = 6,
    NotInitialized = 7,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum InvoiceStatus {
    Open = 0,
    Underpaid = 1,
    Paid = 2,
    Overpaid = 3,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub admin: Address,
    pub watcher: Address,
    pub token: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Invoice {
    pub id: u64,
    pub amount: i128,
    pub paid: i128,
    pub refunded: i128,
    pub status: InvoiceStatus,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Config,
    UnderpaidLocked,
    InvoiceIds,
    Invoice(u64),
    ProcessedEvent(String),
}

#[contractevent(topics = ["PAYTAG", "invoice_created"])]
pub struct InvoiceCreated {
    pub id: u64,
    pub amount: i128,
}

#[contractevent(topics = ["PAYTAG", "payment_recorded"])]
pub struct PaymentRecorded {
    pub id: u64,
    pub amount: i128,
    pub total_paid: i128,
    pub status: InvoiceStatus,
    pub event_id: String,
}

#[contractevent(topics = ["PAYTAG", "invoice_refunded"])]
pub struct InvoiceRefunded {
    pub id: u64,
    pub to: Address,
    pub amount: i128,
    pub total_refunded: i128,
}

#[contractevent(topics = ["PAYTAG", "funds_withdrawn"])]
pub struct FundsWithdrawn {
    pub to: Address,
    pub amount: i128,
}

fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_LIFETIME_THRESHOLD, INSTANCE_BUMP_AMOUNT);
}

fn bump_persistent(env: &Env, key: &DataKey) {
    env.storage()
        .persistent()
        .extend_ttl(key, PERSISTENT_LIFETIME_THRESHOLD, PERSISTENT_BUMP_AMOUNT);
}

fn compute_status(amount: i128, paid: i128) -> InvoiceStatus {
    if paid == 0 {
        InvoiceStatus::Open
    } else if paid < amount {
        InvoiceStatus::Underpaid
    } else if paid == amount {
        InvoiceStatus::Paid
    } else {
        InvoiceStatus::Overpaid
    }
}

fn get_config_or_err(env: &Env) -> Result<Config, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .ok_or(Error::NotInitialized)
}

#[contract]
pub struct PayTagContract;

#[contractimpl]
impl PayTagContract {
    /// Set admin, watcher, and token addresses once at deployment.
    pub fn __constructor(env: Env, admin: Address, watcher: Address, token: Address) {
        let config = Config {
            admin,
            watcher,
            token,
        };
        env.storage().instance().set(&DataKey::Config, &config);
        env.storage()
            .instance()
            .set(&DataKey::UnderpaidLocked, &0i128);
        let ids: Vec<u64> = Vec::new(&env);
        env.storage().instance().set(&DataKey::InvoiceIds, &ids);
        bump_instance(&env);
    }

    /// Create a new invoice. Admin only, unique id, amount > 0.
    pub fn create_invoice(env: Env, id: u64, amount: i128) -> Result<(), Error> {
        let config = get_config_or_err(&env)?;
        config.admin.require_auth();

        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }

        let key = DataKey::Invoice(id);
        if env.storage().persistent().has(&key) {
            return Err(Error::InvoiceAlreadyExists);
        }

        let invoice = Invoice {
            id,
            amount,
            paid: 0,
            refunded: 0,
            status: InvoiceStatus::Open,
        };
        env.storage().persistent().set(&key, &invoice);
        bump_persistent(&env, &key);

        let mut ids: Vec<u64> = env
            .storage()
            .instance()
            .get(&DataKey::InvoiceIds)
            .unwrap_or_else(|| Vec::new(&env));
        ids.push_back(id);
        env.storage().instance().set(&DataKey::InvoiceIds, &ids);
        bump_instance(&env);

        InvoiceCreated { id, amount }.publish(&env);
        Ok(())
    }

    /// Record a payment observed by the trusted watcher. Watcher only, each event_id counted once.
    pub fn record_payment(
        env: Env,
        id: u64,
        amount: i128,
        event_id: String,
    ) -> Result<InvoiceStatus, Error> {
        let config = get_config_or_err(&env)?;
        config.watcher.require_auth();

        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }

        let event_key = DataKey::ProcessedEvent(event_id.clone());
        if env.storage().persistent().has(&event_key) {
            return Err(Error::DuplicateEvent);
        }

        let inv_key = DataKey::Invoice(id);
        let mut invoice: Invoice = env
            .storage()
            .persistent()
            .get(&inv_key)
            .ok_or(Error::InvoiceNotFound)?;

        let prev_locked = if invoice.status == InvoiceStatus::Underpaid {
            invoice.paid - invoice.refunded
        } else {
            0
        };

        invoice.paid += amount;
        invoice.status = compute_status(invoice.amount, invoice.paid);

        let new_locked = if invoice.status == InvoiceStatus::Underpaid {
            invoice.paid - invoice.refunded
        } else {
            0
        };

        let mut total_locked: i128 = env
            .storage()
            .instance()
            .get(&DataKey::UnderpaidLocked)
            .unwrap_or(0);
        total_locked = total_locked - prev_locked + new_locked;
        env.storage()
            .instance()
            .set(&DataKey::UnderpaidLocked, &total_locked);
        bump_instance(&env);

        env.storage().persistent().set(&inv_key, &invoice);
        bump_persistent(&env, &inv_key);

        env.storage().persistent().set(&event_key, &true);
        bump_persistent(&env, &event_key);

        PaymentRecorded {
            id,
            amount,
            total_paid: invoice.paid,
            status: invoice.status,
            event_id,
        }
        .publish(&env);

        Ok(invoice.status)
    }

    /// Refund funds for an invoice. Admin only, never more than was recorded (net of prior refunds).
    pub fn refund(env: Env, id: u64, to: Address, amount: i128) -> Result<(), Error> {
        let config = get_config_or_err(&env)?;
        config.admin.require_auth();

        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }

        let inv_key = DataKey::Invoice(id);
        let mut invoice: Invoice = env
            .storage()
            .persistent()
            .get(&inv_key)
            .ok_or(Error::InvoiceNotFound)?;

        let refundable = invoice.paid - invoice.refunded;
        if amount > refundable {
            return Err(Error::RefundExceedsPaid);
        }

        invoice.refunded += amount;

        if invoice.status == InvoiceStatus::Underpaid {
            let mut total_locked: i128 = env
                .storage()
                .instance()
                .get(&DataKey::UnderpaidLocked)
                .unwrap_or(0);
            total_locked -= amount;
            env.storage()
                .instance()
                .set(&DataKey::UnderpaidLocked, &total_locked);
        }
        bump_instance(&env);

        env.storage().persistent().set(&inv_key, &invoice);
        bump_persistent(&env, &inv_key);

        let token_client = token::Client::new(&env, &config.token);
        token_client.transfer(&env.current_contract_address(), &to, &amount);

        InvoiceRefunded {
            id,
            to,
            amount,
            total_refunded: invoice.refunded,
        }
        .publish(&env);

        Ok(())
    }

    /// Withdraw available funds. Admin only, must not take funds owed on underpaid invoices.
    pub fn withdraw(env: Env, to: Address, amount: i128) -> Result<(), Error> {
        let config = get_config_or_err(&env)?;
        config.admin.require_auth();

        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }

        let token_client = token::Client::new(&env, &config.token);
        let balance = token_client.balance(&env.current_contract_address());
        let total_locked: i128 = env
            .storage()
            .instance()
            .get(&DataKey::UnderpaidLocked)
            .unwrap_or(0);
        let withdrawable = balance - total_locked;

        if amount > withdrawable {
            return Err(Error::InsufficientWithdrawableBalance);
        }

        bump_instance(&env);
        token_client.transfer(&env.current_contract_address(), &to, &amount);

        FundsWithdrawn { to, amount }.publish(&env);
        Ok(())
    }

    /// Read contract configuration.
    pub fn get_config(env: Env) -> Result<Config, Error> {
        bump_instance(&env);
        get_config_or_err(&env)
    }

    /// Read a single invoice by ID.
    pub fn get_invoice(env: Env, id: u64) -> Result<Invoice, Error> {
        let key = DataKey::Invoice(id);
        let invoice: Invoice = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::InvoiceNotFound)?;
        bump_persistent(&env, &key);
        Ok(invoice)
    }

    /// List all created invoice IDs.
    pub fn list_invoice_ids(env: Env) -> Vec<u64> {
        bump_instance(&env);
        env.storage()
            .instance()
            .get(&DataKey::InvoiceIds)
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Return the amount currently withdrawable by admin (balance minus underpaid locked funds).
    pub fn get_withdrawable(env: Env) -> Result<i128, Error> {
        let config = get_config_or_err(&env)?;
        let token_client = token::Client::new(&env, &config.token);
        let balance = token_client.balance(&env.current_contract_address());
        let total_locked: i128 = env
            .storage()
            .instance()
            .get(&DataKey::UnderpaidLocked)
            .unwrap_or(0);
        bump_instance(&env);
        Ok(balance - total_locked)
    }

    /// Check whether an event_id has already been processed.
    pub fn is_event_processed(env: Env, event_id: String) -> bool {
        let key = DataKey::ProcessedEvent(event_id);
        let exists = env.storage().persistent().has(&key);
        if exists {
            bump_persistent(&env, &key);
        }
        exists
    }
}

#[cfg(test)]
mod test;
