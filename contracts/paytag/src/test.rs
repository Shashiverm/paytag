#![cfg(test)]

use super::*;
use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Env, IntoVal, String,
};

fn setup_test(
    env: &Env,
) -> (
    PayTagContractClient<'_>,
    Address,
    Address,
    Address,
    TokenClient<'_>,
    StellarAssetClient<'_>,
) {
    let admin = Address::generate(env);
    let watcher = Address::generate(env);
    let token_admin = Address::generate(env);
    let sac = env.register_stellar_asset_contract_v2(token_admin.clone());
    let token_id = sac.address();
    let token_client = TokenClient::new(env, &token_id);
    let token_sac_client = StellarAssetClient::new(env, &token_id);

    let contract_id = env.register(PayTagContract, (&admin, &watcher, &token_id));
    let client = PayTagContractClient::new(env, &contract_id);

    (
        client,
        admin,
        watcher,
        contract_id,
        token_client,
        token_sac_client,
    )
}

#[test]
fn test_authorization_enforced() {
    let env = Env::default();
    let (client, admin, watcher, _cid, _tok, _sac) = setup_test(&env);
    let stranger = Address::generate(&env);

    // Non-admin cannot create_invoice
    let res = client
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &client.address,
                fn_name: "create_invoice",
                args: (1u64, 100i128).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_create_invoice(&1, &100);
    assert!(res.is_err());

    // Admin can create_invoice
    client
        .mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &client.address,
                fn_name: "create_invoice",
                args: (1u64, 100i128).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .create_invoice(&1, &100);

    // Non-watcher (even admin!) cannot record_payment
    let ev = String::from_str(&env, "ev-1");
    let res = client
        .mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &client.address,
                fn_name: "record_payment",
                args: (1u64, 100i128, ev.clone()).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_record_payment(&1, &100, &ev);
    assert!(res.is_err());

    // Non-admin (even watcher!) cannot refund or withdraw
    let res = client
        .mock_auths(&[MockAuth {
            address: &watcher,
            invoke: &MockAuthInvoke {
                contract: &client.address,
                fn_name: "refund",
                args: (1u64, stranger.clone(), 10i128).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_refund(&1, &stranger, &10);
    assert!(res.is_err());

    let res = client
        .mock_auths(&[MockAuth {
            address: &watcher,
            invoke: &MockAuthInvoke {
                contract: &client.address,
                fn_name: "withdraw",
                args: (stranger.clone(), 10i128).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_withdraw(&stranger, &10);
    assert!(res.is_err());
}

#[test]
fn test_duplicate_ids_and_invalid_amount() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, _watcher, _cid, _tok, _sac) = setup_test(&env);

    assert_eq!(
        client.try_create_invoice(&1, &0),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        client.try_create_invoice(&1, &-50),
        Err(Ok(Error::InvalidAmount))
    );

    client.create_invoice(&1, &500);
    assert_eq!(
        client.try_create_invoice(&1, &500),
        Err(Ok(Error::InvoiceAlreadyExists))
    );
}

#[test]
fn test_duplicate_events_prevented() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, _watcher, _cid, _tok, _sac) = setup_test(&env);

    client.create_invoice(&10, &1000);
    let ev = String::from_str(&env, "0001-0000");

    assert_eq!(client.record_payment(&10, &400, &ev), InvoiceStatus::Underpaid);
    assert!(client.is_event_processed(&ev));

    assert_eq!(
        client.try_record_payment(&10, &400, &ev),
        Err(Ok(Error::DuplicateEvent))
    );
    let inv = client.get_invoice(&10);
    assert_eq!(inv.paid, 400);
}

#[test]
fn test_partial_paid_and_overpaid_statuses() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, _watcher, _cid, _tok, _sac) = setup_test(&env);

    client.create_invoice(&1, &1000);
    client.create_invoice(&2, &1000);
    client.create_invoice(&3, &1000);

    assert_eq!(client.get_invoice(&1).status, InvoiceStatus::Open);

    // Partial payments add up on invoice 1
    assert_eq!(
        client.record_payment(&1, &300, &String::from_str(&env, "ev-1a")),
        InvoiceStatus::Underpaid
    );
    assert_eq!(
        client.record_payment(&1, &700, &String::from_str(&env, "ev-1b")),
        InvoiceStatus::Paid
    );
    assert_eq!(client.get_invoice(&1).paid, 1000);

    // Exact payment on invoice 2
    assert_eq!(
        client.record_payment(&2, &1000, &String::from_str(&env, "ev-2a")),
        InvoiceStatus::Paid
    );

    // Overpayment on invoice 3
    assert_eq!(
        client.record_payment(&3, &1250, &String::from_str(&env, "ev-3a")),
        InvoiceStatus::Overpaid
    );
    assert_eq!(client.get_invoice(&3).paid, 1250);
}

#[test]
fn test_refund_limits() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, _watcher, cid, tok, sac) = setup_test(&env);
    let payer = Address::generate(&env);

    client.create_invoice(&7, &1000);
    sac.mint(&cid, &400);
    client.record_payment(&7, &400, &String::from_str(&env, "ev-7"));

    // Cannot refund 0 or negative or more than recorded
    assert_eq!(
        client.try_refund(&7, &payer, &0),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        client.try_refund(&7, &payer, &401),
        Err(Ok(Error::RefundExceedsPaid))
    );

    // Refund 250 succeeds
    client.refund(&7, &payer, &250);
    assert_eq!(tok.balance(&payer), 250);
    assert_eq!(client.get_invoice(&7).refunded, 250);

    // Remaining refundable is 150; 151 must fail
    assert_eq!(
        client.try_refund(&7, &payer, &151),
        Err(Ok(Error::RefundExceedsPaid))
    );
    client.refund(&7, &payer, &150);
    assert_eq!(tok.balance(&payer), 400);
}

#[test]
fn test_withdraw_respects_underpaid_funds() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, _watcher, cid, tok, sac) = setup_test(&env);
    let treasury = Address::generate(&env);

    client.create_invoice(&1, &1000);
    client.create_invoice(&2, &500);

    // Fund contract & record underpayment on invoice 1 (400) and full payment on invoice 2 (500)
    sac.mint(&cid, &900);
    client.record_payment(&1, &400, &String::from_str(&env, "ev-1"));
    client.record_payment(&2, &500, &String::from_str(&env, "ev-2"));

    // Only 500 from paid invoice 2 is withdrawable; 400 from underpaid invoice 1 is locked
    assert_eq!(client.get_withdrawable(), 500);
    assert_eq!(
        client.try_withdraw(&treasury, &501),
        Err(Ok(Error::InsufficientWithdrawableBalance))
    );

    client.withdraw(&treasury, &500);
    assert_eq!(tok.balance(&treasury), 500);
    assert_eq!(client.get_withdrawable(), 0);

    // Completing invoice 1 unlocks its funds for withdrawal
    sac.mint(&cid, &600);
    client.record_payment(&1, &600, &String::from_str(&env, "ev-1b"));
    assert_eq!(client.get_withdrawable(), 1000);

    client.withdraw(&treasury, &1000);
    assert_eq!(tok.balance(&treasury), 1500);
    assert_eq!(tok.balance(&cid), 0);
}
