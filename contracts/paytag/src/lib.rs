#![no_std]
use soroban_sdk::{contract, contractimpl, Env};

#[contract]
pub struct PayTagContract;

#[contractimpl]
impl PayTagContract {
    /// Minimal entrypoint to verify deployment for Step 1.
    pub fn ping(_env: Env) -> u32 {
        30
    }
}
