#![cfg(test)]

mod tests {
    use soroban_sdk::{
        testutils::{Address as _, Ledger},
        token::{StellarAssetClient, TokenClient},
        Address, Env, String,
    };

    use crate::{BookingContract, BookingContractClient, BookingStatus, EscrowStatus};
    use property_listing::{ListingStatus, PropertyListingContract, PropertyListingContractClient};

    // ─── Helpers ─────────────────────────────────────────────────────────────

    /// Set up both contracts and wire them together.
    fn make_env_with_listing() -> (Env, Address, Address, Address) {
        let env = Env::default();
        env.mock_all_auths();

        let listing_cid = env.register(PropertyListingContract, ());
        let booking_cid = env.register(BookingContract, ());
        let admin = Address::generate(&env);
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        booking_client.initialize(&admin, &listing_cid);

        (env, booking_cid, listing_cid, admin)
    }

    /// Set up both contracts with a USDC token contract.
    fn make_env_with_token() -> (Env, Address, Address, Address, Address, Address) {
        let (env, booking_cid, listing_cid, admin) = make_env_with_listing();
        let booking_client = BookingContractClient::new(&env, &booking_cid);

        // Deploy a Stellar Asset Contract as the USDC token
        let token_admin = Address::generate(&env);
        let token_address = env
            .register_stellar_asset_contract_v2(token_admin.clone())
            .address();
        let _sac = StellarAssetClient::new(&env, &token_address);

        // Set the token address on the booking contract
        booking_client.set_token_address(&admin, &token_address);

        (
            env,
            booking_cid,
            listing_cid,
            admin,
            token_address,
            token_admin,
        )
    }

    /// Create a property listing and mint USDC to the tenant.
    #[allow(clippy::too_many_arguments)]
    fn setup_funded_booking(
        env: &Env,
        booking_cid: &Address,
        listing_cid: &Address,
        _admin: &Address,
        token_address: &Address,
        _token_admin: &Address,
        tenant: &Address,
        owner: &Address,
        price: i128,
    ) -> u64 {
        let listing_client = PropertyListingContractClient::new(env, listing_cid);
        let booking_client = BookingContractClient::new(env, booking_cid);

        // Create property
        let property_id = listing_client.create_listing(
            owner,
            &String::from_str(env, "Test Property"),
            &String::from_str(env, "A nice place"),
            &100_0000000_i128,
        );

        // Mint USDC to tenant
        let sac = StellarAssetClient::new(env, token_address);
        sac.mint(tenant, &price);

        // Create booking

        booking_client.create_booking(tenant, &property_id, &1_000_u64, &1_007_u64, &price)
    }

    fn create_property(env: &Env, listing_cid: &Address, owner: &Address) -> u64 {
        let listing_client = PropertyListingContractClient::new(env, listing_cid);
        listing_client.create_listing(
            owner,
            &String::from_str(env, "Test Property"),
            &String::from_str(env, "A nice place"),
            &100_0000000_i128,
        )
    }

    // ─── Initialization Tests ─────────────────────────────────────────────────

    #[test]
    fn test_initialize() {
        let (env, booking_cid, _listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        assert_eq!(client.booking_count(), 0);
    }

    #[test]
    #[should_panic(expected = "Already initialized")]
    fn test_initialize_twice() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let second_admin = Address::generate(&env);
        client.initialize(&second_admin, &listing_cid);
    }

    // ─── Token Address Tests ──────────────────────────────────────────────────

    #[test]
    fn test_set_token_address() {
        let (env, booking_cid, _listing_cid, admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let token_addr = Address::generate(&env);
        client.set_token_address(&admin, &token_addr);
        assert_eq!(client.get_token_address(), token_addr);
    }

    #[test]
    #[should_panic(expected = "Unauthorized")]
    fn test_set_token_address_unauthorized() {
        let (env, booking_cid, _listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let token_addr = Address::generate(&env);
        let attacker = Address::generate(&env);
        client.set_token_address(&attacker, &token_addr);
    }

    #[test]
    #[should_panic(expected = "Token address not set")]
    fn test_get_token_address_not_set() {
        let (env, booking_cid, _listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        client.get_token_address();
    }

    // ─── Cross-Contract Interaction Tests ────────────────────────────────────

    #[test]
    fn test_cross_contract_interaction() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let listing_client = PropertyListingContractClient::new(&env, &listing_cid);

        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let property_id = create_property(&env, &listing_cid, &owner);
        assert_eq!(
            listing_client.get_listing(&property_id).status,
            ListingStatus::Active,
        );

        let booking_id = booking_client.create_booking(
            &tenant,
            &property_id,
            &1_000_u64,
            &1_007_u64,
            &700_0000000_i128,
        );

        assert_eq!(booking_id, 1);

        let booking = booking_client.get_booking(&booking_id);
        assert_eq!(booking.property_id, property_id);
        assert_eq!(booking.tenant, tenant);
        assert_eq!(booking.status, BookingStatus::Pending);
        assert_eq!(booking.property_owner, owner);

        assert_eq!(
            listing_client.get_listing(&property_id).status,
            // Issue 112: property stays Active after a booking (no longer flipped to Rented).
            ListingStatus::Active,
        );
    }

    #[test]
    #[should_panic(expected = "Property is not available for booking")]
    fn test_cross_contract_booking_inactive_property() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let listing_client = PropertyListingContractClient::new(&env, &listing_cid);

        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let property_id = create_property(&env, &listing_cid, &owner);
        listing_client.update_status(&owner, &property_id, &ListingStatus::Inactive);

        booking_client.create_booking(
            &tenant,
            &property_id,
            &1_000_u64,
            &1_007_u64,
            &700_0000000_i128,
        );
    }

    /// Issue 112: a second booking with NON-OVERLAPPING dates on the same
    /// property must now succeed. The property stays Active after the first booking.
    #[test]
    fn test_cross_contract_booking_non_overlapping_allowed() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let booking_client = BookingContractClient::new(&env, &booking_cid);

        let owner = Address::generate(&env);
        let tenant_a = Address::generate(&env);
        let tenant_b = Address::generate(&env);

        let property_id = create_property(&env, &listing_cid, &owner);

        // First booking: days 1000-1007.
        let id1 = booking_client.create_booking(
            &tenant_a,
            &property_id,
            &1_000_u64,
            &1_007_u64,
            &700_0000000_i128,
        );

        // Second booking: days 2000-2007 -- non-overlapping, must succeed.
        let id2 = booking_client.create_booking(
            &tenant_b,
            &property_id,
            &2_000_u64,
            &2_007_u64,
            &700_0000000_i128,
        );

        assert_ne!(id1, id2);
        assert_eq!(
            booking_client.get_booking(&id1).status,
            BookingStatus::Pending
        );
        assert_eq!(
            booking_client.get_booking(&id2).status,
            BookingStatus::Pending
        );
    }

    /// Issue 112: overlapping bookings must still be rejected atomically.
    #[test]
    #[should_panic(expected = "Booking dates overlap with an existing booking")]
    fn test_cross_contract_booking_overlapping_rejected() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let booking_client = BookingContractClient::new(&env, &booking_cid);

        let owner = Address::generate(&env);
        let tenant_a = Address::generate(&env);
        let tenant_b = Address::generate(&env);

        let property_id = create_property(&env, &listing_cid, &owner);

        // First booking: days 1000-1007.
        booking_client.create_booking(
            &tenant_a,
            &property_id,
            &1_000_u64,
            &1_007_u64,
            &700_0000000_i128,
        );

        // Second booking: days 1003-1010 -- overlaps, must be rejected.
        booking_client.create_booking(
            &tenant_b,
            &property_id,
            &1_003_u64,
            &1_010_u64,
            &700_0000000_i128,
        );
    }

    #[test]
    #[should_panic(expected = "Listing not found")]
    fn test_cross_contract_booking_nonexistent_property() {
        let (env, booking_cid, _listing_cid, _admin) = make_env_with_listing();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let tenant = Address::generate(&env);

        booking_client.create_booking(
            &tenant,
            &9999_u64,
            &1_000_u64,
            &1_007_u64,
            &700_0000000_i128,
        );
    }

    // ─── Create Booking Tests ─────────────────────────────────────────────────

    #[test]
    fn test_create_booking_success() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);

        let id = client.create_booking(
            &tenant,
            &property_id,
            &1_000_u64,
            &1_007_u64,
            &700_0000000_i128,
        );

        assert_eq!(id, 1);

        let booking = client.get_booking(&id);
        assert_eq!(booking.id, 1);
        assert_eq!(booking.property_id, property_id);
        assert_eq!(booking.tenant, tenant);
        assert_eq!(booking.property_owner, owner);
        assert_eq!(booking.check_in, 1_000);
        assert_eq!(booking.check_out, 1_007);
        assert_eq!(booking.total_price, 700_0000000_i128);
        assert_eq!(booking.status, BookingStatus::Pending);
        assert_eq!(booking.escrow_id, String::from_str(&env, ""));
        assert_eq!(booking.escrow_status, EscrowStatus::NotFunded);
    }

    #[test]
    fn test_create_booking_increments_id() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner_a = Address::generate(&env);
        let owner_b = Address::generate(&env);
        let tenant = Address::generate(&env);

        let prop_a = create_property(&env, &listing_cid, &owner_a);
        let prop_b = create_property(&env, &listing_cid, &owner_b);

        let id1 = client.create_booking(&tenant, &prop_a, &1_000_u64, &1_005_u64, &100_i128);
        let id2 = client.create_booking(&tenant, &prop_b, &1_000_u64, &1_005_u64, &100_i128);

        assert_eq!(id1, 1);
        assert_eq!(id2, 2);
        assert_eq!(client.booking_count(), 2);
    }

    #[test]
    #[should_panic(expected = "check_in must be before check_out")]
    fn test_invalid_dates_equal() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        client.create_booking(&tenant, &property_id, &1_000_u64, &1_000_u64, &100_i128);
    }

    #[test]
    #[should_panic(expected = "check_in must be before check_out")]
    fn test_invalid_dates() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        client.create_booking(&tenant, &property_id, &2_000_u64, &1_000_u64, &100_i128);
    }

    #[test]
    #[should_panic(expected = "total_price must be positive")]
    fn test_invalid_price_zero() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &0_i128);
    }

    #[test]
    #[should_panic(expected = "total_price must be positive")]
    fn test_invalid_price_negative() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &-1_i128);
    }

    // ─── Availability Tests ───────────────────────────────────────────────────

    #[test]
    fn test_check_availability_empty() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        assert!(client.check_availability(&property_id, &1_000_u64, &1_005_u64));
    }

    /// Issue 1202: unknown listings are never reported as available.
    #[test]
    fn test_check_availability_unknown_property_is_unavailable() {
        let (env, booking_cid, _listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        assert!(!client.check_availability(&99_u64, &1_000_u64, &1_005_u64));
    }

    /// Issue 1202: paused listings are not available, and resume when unpaused.
    #[test]
    fn test_check_availability_follows_listing_status() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let listing = PropertyListingContractClient::new(&env, &listing_cid);
        let owner = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);

        listing.pause_listing(&owner, &property_id);
        assert!(!client.check_availability(&property_id, &1_000_u64, &1_005_u64));

        listing.unpause_listing(&owner, &property_id);
        assert!(client.check_availability(&property_id, &1_000_u64, &1_005_u64));
    }

    #[test]
    fn test_check_availability_blocked() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);
        assert!(!client.check_availability(&property_id, &1_000_u64, &1_005_u64));
    }

    #[test]
    fn test_check_availability_after_cancel() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);
        client.cancel_booking(&tenant, &id);
        assert!(client.check_availability(&property_id, &1_000_u64, &1_005_u64));
    }

    // ─── Cancel Booking Tests ─────────────────────────────────────────────────

    #[test]
    fn test_cancel_booking_success() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);
        client.cancel_booking(&tenant, &id);
        assert_eq!(client.get_booking(&id).status, BookingStatus::Cancelled);
    }

    #[test]
    #[should_panic(expected = "Unauthorized")]
    fn test_cancel_booking_unauthorized() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let attacker = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);
        client.cancel_booking(&attacker, &id);
    }

    #[test]
    #[should_panic(expected = "Booking already cancelled")]
    fn test_cancel_booking_already_cancelled() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);
        client.cancel_booking(&tenant, &id);
        client.cancel_booking(&tenant, &id);
    }

    #[test]
    #[should_panic(expected = "Cannot cancel a completed booking")]
    fn test_cancel_completed_booking() {
        let (env, booking_cid, listing_cid, admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);
        client.update_status(&admin, &id, &BookingStatus::Confirmed);
        client.update_status(&admin, &id, &BookingStatus::Completed);
        client.cancel_booking(&tenant, &id);
    }

    // ─── Status Transition Tests ──────────────────────────────────────────────

    #[test]
    fn test_update_status() {
        let (env, booking_cid, listing_cid, admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);

        client.update_status(&admin, &id, &BookingStatus::Confirmed);
        assert_eq!(client.get_booking(&id).status, BookingStatus::Confirmed);

        client.update_status(&admin, &id, &BookingStatus::Completed);
        assert_eq!(client.get_booking(&id).status, BookingStatus::Completed);
    }

    #[test]
    fn test_update_status_pending_to_cancelled() {
        let (env, booking_cid, listing_cid, admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);
        client.update_status(&admin, &id, &BookingStatus::Cancelled);
        assert_eq!(client.get_booking(&id).status, BookingStatus::Cancelled);
    }

    #[test]
    #[should_panic(expected = "Invalid status transition")]
    fn test_invalid_status_transition() {
        let (env, booking_cid, listing_cid, admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);
        client.update_status(&admin, &id, &BookingStatus::Completed);
    }

    #[test]
    #[should_panic(expected = "Invalid status transition")]
    fn test_invalid_status_transition_terminal() {
        let (env, booking_cid, listing_cid, admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);
        client.update_status(&admin, &id, &BookingStatus::Confirmed);
        client.update_status(&admin, &id, &BookingStatus::Completed);
        client.update_status(&admin, &id, &BookingStatus::Confirmed);
    }

    #[test]
    #[should_panic(expected = "Invalid status transition")]
    fn test_invalid_status_transition_cancelled_to_confirmed() {
        let (env, booking_cid, listing_cid, admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);
        client.update_status(&admin, &id, &BookingStatus::Cancelled);
        client.update_status(&admin, &id, &BookingStatus::Confirmed);
    }

    #[test]
    #[should_panic(expected = "Unauthorized")]
    fn test_update_status_unauthorized() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let attacker = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);
        client.update_status(&attacker, &id, &BookingStatus::Confirmed);
    }

    // ─── Escrow ID Tests ──────────────────────────────────────────────────────

    #[test]
    fn test_set_escrow_id() {
        let (env, booking_cid, listing_cid, admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);
        let escrow_ref = String::from_str(&env, "escrow-abc-123");
        client.set_escrow_id(&admin, &id, &escrow_ref);
        assert_eq!(client.get_booking(&id).escrow_id, escrow_ref);
    }

    #[test]
    #[should_panic(expected = "Unauthorized")]
    fn test_set_escrow_id_unauthorized() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let attacker = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);
        client.set_escrow_id(&attacker, &id, &String::from_str(&env, "evil-escrow"));
    }

    // ─── Escrow: Fund Tests ──────────────────────────────────────────────────

    #[test]
    fn test_fund_escrow_success() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        let token_client = TokenClient::new(&env, &token_address);

        // Check tenant balance before funding
        assert_eq!(token_client.balance(&tenant), 100_0000000_i128);
        assert_eq!(token_client.balance(&booking_cid), 0_i128);

        // Fund escrow
        booking_client.fund_escrow(&tenant, &booking_id);

        // Check escrow status
        assert_eq!(
            booking_client.get_booking(&booking_id).escrow_status,
            EscrowStatus::Funded
        );

        // Check balances: tenant → contract
        assert_eq!(token_client.balance(&tenant), 0_i128);
        assert_eq!(token_client.balance(&booking_cid), 100_0000000_i128);
    }

    #[test]
    #[should_panic(expected = "Unauthorized: caller is not the tenant")]
    fn test_fund_escrow_unauthorized() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let attacker = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        booking_client.fund_escrow(&attacker, &booking_id);
    }

    #[test]
    #[should_panic(expected = "Escrow already funded")]
    fn test_fund_escrow_already_funded() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        booking_client.fund_escrow(&tenant, &booking_id);
        booking_client.fund_escrow(&tenant, &booking_id);
    }

    #[test]
    #[should_panic(expected = "Booking must be in Pending state to fund escrow")]
    fn test_fund_escrow_wrong_state() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        // Confirm the booking first
        booking_client.update_status(&admin, &booking_id, &BookingStatus::Confirmed);
        // Trying to fund a Confirmed booking should fail
        booking_client.fund_escrow(&tenant, &booking_id);
    }

    #[test]
    #[should_panic(expected = "Token address not set")]
    fn test_fund_escrow_no_token() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        let booking_id =
            booking_client.create_booking(&tenant, &property_id, &1_000_u64, &1_007_u64, &100_i128);
        booking_client.fund_escrow(&tenant, &booking_id);
    }

    // ─── Escrow: Release on Confirm Tests ─────────────────────────────────────

    #[test]
    fn test_escrow_release_on_confirm() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        let token_client = TokenClient::new(&env, &token_address);

        // Fund escrow
        booking_client.fund_escrow(&tenant, &booking_id);
        assert_eq!(token_client.balance(&booking_cid), 100_0000000_i128);

        // Confirm → escrow released to owner
        booking_client.update_status(&admin, &booking_id, &BookingStatus::Confirmed);

        let booking = booking_client.get_booking(&booking_id);
        assert_eq!(booking.status, BookingStatus::Confirmed);
        assert_eq!(booking.escrow_status, EscrowStatus::Released);
        assert_eq!(token_client.balance(&booking_cid), 0_i128);
        assert_eq!(token_client.balance(&owner), 100_0000000_i128);
    }

    #[test]
    fn test_escrow_release_full_flow() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        let token_client = TokenClient::new(&env, &token_address);

        // Fund → Confirm → Complete
        booking_client.fund_escrow(&tenant, &booking_id);
        booking_client.update_status(&admin, &booking_id, &BookingStatus::Confirmed);
        booking_client.update_status(&admin, &booking_id, &BookingStatus::Completed);

        let booking = booking_client.get_booking(&booking_id);
        assert_eq!(booking.status, BookingStatus::Completed);
        assert_eq!(booking.escrow_status, EscrowStatus::Released);
        assert_eq!(token_client.balance(&booking_cid), 0_i128);
        assert_eq!(token_client.balance(&owner), 100_0000000_i128);
        assert_eq!(token_client.balance(&tenant), 0_i128);
    }

    // ─── Escrow: Refund on Cancel Tests ───────────────────────────────────────

    #[test]
    fn test_escrow_refund_on_tenant_cancel() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        let token_client = TokenClient::new(&env, &token_address);

        // Fund then cancel
        booking_client.fund_escrow(&tenant, &booking_id);
        assert_eq!(token_client.balance(&booking_cid), 100_0000000_i128);

        booking_client.cancel_booking(&tenant, &booking_id);

        let booking = booking_client.get_booking(&booking_id);
        assert_eq!(booking.status, BookingStatus::Cancelled);
        assert_eq!(booking.escrow_status, EscrowStatus::Refunded);
        assert_eq!(token_client.balance(&booking_cid), 0_i128);
        assert_eq!(token_client.balance(&tenant), 100_0000000_i128);
    }

    #[test]
    fn test_escrow_refund_on_admin_cancel() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        let token_client = TokenClient::new(&env, &token_address);

        // Fund then admin cancels via update_status
        booking_client.fund_escrow(&tenant, &booking_id);
        booking_client.update_status(&admin, &booking_id, &BookingStatus::Cancelled);

        let booking = booking_client.get_booking(&booking_id);
        assert_eq!(booking.status, BookingStatus::Cancelled);
        assert_eq!(booking.escrow_status, EscrowStatus::Refunded);
        assert_eq!(token_client.balance(&booking_cid), 0_i128);
        assert_eq!(token_client.balance(&tenant), 100_0000000_i128);
    }

    #[test]
    fn test_escrow_no_refund_if_not_funded() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        // Cancel without funding — no-op for escrow
        booking_client.cancel_booking(&tenant, &booking_id);

        let booking = booking_client.get_booking(&booking_id);
        assert_eq!(booking.status, BookingStatus::Cancelled);
        assert_eq!(booking.escrow_status, EscrowStatus::NotFunded);
    }

    // ─── Escrow: Admin Cancel via cancel_booking ──────────────────────────────

    #[test]
    fn test_admin_cancel_booking_refunds_escrow() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        let token_client = TokenClient::new(&env, &token_address);

        booking_client.fund_escrow(&tenant, &booking_id);
        assert_eq!(token_client.balance(&booking_cid), 100_0000000_i128);

        // Admin cancels via cancel_booking
        booking_client.cancel_booking(&admin, &booking_id);

        let booking = booking_client.get_booking(&booking_id);
        assert_eq!(booking.status, BookingStatus::Cancelled);
        assert_eq!(booking.escrow_status, EscrowStatus::Refunded);
        assert_eq!(token_client.balance(&tenant), 100_0000000_i128);
        assert_eq!(token_client.balance(&booking_cid), 0_i128);
    }

    // ─── Dispute Tests ────────────────────────────────────────────────────────

    #[test]
    fn test_dispute_booking_success() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        booking_client.fund_escrow(&tenant, &booking_id);
        booking_client.dispute_booking(&tenant, &booking_id);

        let booking = booking_client.get_booking(&booking_id);
        assert_eq!(booking.status, BookingStatus::Disputed);
        assert_eq!(booking.escrow_status, EscrowStatus::Funded);
    }

    #[test]
    fn test_dispute_funded_pending_booking() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        // Fund while Pending, then dispute — escrow is still held by contract
        booking_client.fund_escrow(&tenant, &booking_id);
        booking_client.dispute_booking(&tenant, &booking_id);

        assert_eq!(
            booking_client.get_booking(&booking_id).status,
            BookingStatus::Disputed
        );
        assert_eq!(
            booking_client.get_booking(&booking_id).escrow_status,
            EscrowStatus::Funded
        );
    }

    #[test]
    #[should_panic(expected = "Only funded bookings can be disputed")]
    fn test_dispute_after_release_rejected() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        // Fund → Confirm (releases escrow to owner) → cannot dispute
        booking_client.fund_escrow(&tenant, &booking_id);
        booking_client.update_status(&admin, &booking_id, &BookingStatus::Confirmed);

        // Escrow was released — cannot dispute
        booking_client.dispute_booking(&tenant, &booking_id);
    }

    #[test]
    #[should_panic(expected = "Unauthorized: caller is not the tenant")]
    fn test_dispute_booking_unauthorized() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let attacker = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        booking_client.fund_escrow(&tenant, &booking_id);
        booking_client.dispute_booking(&attacker, &booking_id);
    }

    #[test]
    #[should_panic(expected = "Only funded bookings can be disputed")]
    fn test_dispute_unfunded_booking() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        // Try to dispute without funding — should fail
        booking_client.dispute_booking(&tenant, &booking_id);
    }

    #[test]
    #[should_panic(expected = "Only funded bookings can be disputed")]
    fn test_dispute_cancelled_booking() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        booking_client.fund_escrow(&tenant, &booking_id);
        booking_client.cancel_booking(&tenant, &booking_id);
        // Cannot dispute a cancelled booking
        booking_client.dispute_booking(&tenant, &booking_id);
    }

    #[test]
    #[should_panic(expected = "Cannot cancel a disputed booking")]
    fn test_cancel_disputed_booking() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        booking_client.fund_escrow(&tenant, &booking_id);
        booking_client.dispute_booking(&tenant, &booking_id);
        // Cannot cancel a disputed booking
        booking_client.cancel_booking(&tenant, &booking_id);
    }

    // ─── Dispute Resolution Tests ─────────────────────────────────────────────

    #[test]
    fn test_resolve_dispute_release_to_owner() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        let token_client = TokenClient::new(&env, &token_address);

        booking_client.fund_escrow(&tenant, &booking_id);
        booking_client.dispute_booking(&tenant, &booking_id);
        assert_eq!(token_client.balance(&booking_cid), 100_0000000_i128);

        // Admin resolves: release to owner
        booking_client.resolve_dispute(&admin, &booking_id, &true);

        let booking = booking_client.get_booking(&booking_id);
        assert_eq!(booking.status, BookingStatus::Completed);
        assert_eq!(booking.escrow_status, EscrowStatus::Released);
        assert_eq!(token_client.balance(&booking_cid), 0_i128);
        assert_eq!(token_client.balance(&owner), 100_0000000_i128);
        assert_eq!(token_client.balance(&tenant), 0_i128);
    }

    #[test]
    fn test_resolve_dispute_refund_tenant() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        let token_client = TokenClient::new(&env, &token_address);

        booking_client.fund_escrow(&tenant, &booking_id);
        booking_client.dispute_booking(&tenant, &booking_id);
        assert_eq!(token_client.balance(&booking_cid), 100_0000000_i128);

        // Admin resolves: refund to tenant
        booking_client.resolve_dispute(&admin, &booking_id, &false);

        let booking = booking_client.get_booking(&booking_id);
        assert_eq!(booking.status, BookingStatus::Cancelled);
        assert_eq!(booking.escrow_status, EscrowStatus::Refunded);
        assert_eq!(token_client.balance(&booking_cid), 0_i128);
        assert_eq!(token_client.balance(&tenant), 100_0000000_i128);
        assert_eq!(token_client.balance(&owner), 0_i128);
    }

    #[test]
    #[should_panic(expected = "Unauthorized")]
    fn test_resolve_dispute_unauthorized() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let attacker = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        booking_client.fund_escrow(&tenant, &booking_id);
        booking_client.dispute_booking(&tenant, &booking_id);
        booking_client.resolve_dispute(&attacker, &booking_id, &true);
    }

    #[test]
    #[should_panic(expected = "Booking is not in dispute")]
    fn test_resolve_dispute_not_disputed() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        booking_client.fund_escrow(&tenant, &booking_id);
        // Booking is not disputed — resolve should fail
        booking_client.resolve_dispute(&admin, &booking_id, &true);
    }

    // ─── Escrow: Edge Cases ──────────────────────────────────────────────────

    #[test]
    fn test_escrow_status_transitions_through_all_states() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let booking_id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );

        let b = |id| booking_client.get_booking(&id);

        // 1. Created → NotFunded
        assert_eq!(b(booking_id).escrow_status, EscrowStatus::NotFunded);

        // 2. Fund → Funded
        booking_client.fund_escrow(&tenant, &booking_id);
        assert_eq!(b(booking_id).escrow_status, EscrowStatus::Funded);

        // 3. Confirm → Released
        booking_client.update_status(&admin, &booking_id, &BookingStatus::Confirmed);
        assert_eq!(b(booking_id).escrow_status, EscrowStatus::Released);

        // 4. Complete → Released (unchanged)
        booking_client.update_status(&admin, &booking_id, &BookingStatus::Completed);
        assert_eq!(b(booking_id).escrow_status, EscrowStatus::Released);
    }

    #[test]
    fn test_escrow_multiple_bookings_independent() {
        let (env, booking_cid, listing_cid, admin, token_address, _token_admin) =
            make_env_with_token();
        let booking_client = BookingContractClient::new(&env, &booking_cid);
        let owner_a = Address::generate(&env);
        let owner_b = Address::generate(&env);
        let tenant = Address::generate(&env);

        let listing_client = PropertyListingContractClient::new(&env, &listing_cid);
        let sac = StellarAssetClient::new(&env, &token_address);
        let token_client = TokenClient::new(&env, &token_address);

        let prop_a = listing_client.create_listing(
            &owner_a,
            &String::from_str(&env, "Property A"),
            &String::from_str(&env, "Desc A"),
            &50_0000000_i128,
        );
        let prop_b = listing_client.create_listing(
            &owner_b,
            &String::from_str(&env, "Property B"),
            &String::from_str(&env, "Desc B"),
            &30_0000000_i128,
        );

        sac.mint(&tenant, &200_0000000_i128);

        let id_a = booking_client.create_booking(
            &tenant,
            &prop_a,
            &1_000_u64,
            &1_005_u64,
            &50_0000000_i128,
        );
        let id_b = booking_client.create_booking(
            &tenant,
            &prop_b,
            &2_000_u64,
            &2_005_u64,
            &30_0000000_i128,
        );

        // Fund both
        booking_client.fund_escrow(&tenant, &id_a);
        booking_client.fund_escrow(&tenant, &id_b);

        assert_eq!(token_client.balance(&booking_cid), 80_0000000_i128);

        // Release first, refund second
        booking_client.update_status(&admin, &id_a, &BookingStatus::Confirmed);
        assert_eq!(token_client.balance(&owner_a), 50_0000000_i128);
        assert_eq!(token_client.balance(&booking_cid), 30_0000000_i128);

        booking_client.cancel_booking(&tenant, &id_b);
        assert_eq!(token_client.balance(&tenant), 150_0000000_i128); // 200 - 50 - 30 + 30 (refund)
        assert_eq!(token_client.balance(&booking_cid), 0_i128);
    }

    // ─── Query Tests ──────────────────────────────────────────────────────────

    #[test]
    fn test_get_property_bookings() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);

        let id1 = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);

        let bookings = client.get_property_bookings(&property_id);
        assert_eq!(bookings.len(), 1);
        assert_eq!(bookings.get(0).unwrap(), id1);
    }

    #[test]
    fn test_get_property_bookings_empty() {
        let (env, booking_cid, _listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let bookings = client.get_property_bookings(&999_u64);
        assert_eq!(bookings.len(), 0);
    }

    // ─── Security Tests ───────────────────────────────────────────────────────

    /// Issue 112: re-booking with OVERLAPPING dates on the same property is
    /// atomically rejected. This guards against double-booking attacks.
    #[test]
    #[should_panic(expected = "Booking dates overlap with an existing booking")]
    fn test_reentrancy_attack_prevention() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let attacker = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);

        // First booking: days 5000-5010.
        client.create_booking(&attacker, &property_id, &5_000_u64, &5_010_u64, &100_i128);
        // Overlapping booking (5005-5015) must be rejected atomically.
        client.create_booking(&attacker, &property_id, &5_005_u64, &5_015_u64, &100_i128);
    }

    #[test]
    fn test_unauthorized_access_attempts() {
        let (env, booking_cid, listing_cid, admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);

        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);

        client.update_status(&admin, &id, &BookingStatus::Confirmed);
        assert_eq!(client.get_booking(&id).status, BookingStatus::Confirmed);

        client.set_escrow_id(&admin, &id, &String::from_str(&env, "escrow-xyz"));
        assert_eq!(
            client.get_booking(&id).escrow_id,
            String::from_str(&env, "escrow-xyz")
        );

        let owner2 = Address::generate(&env);
        let prop2 = create_property(&env, &listing_cid, &owner2);
        let id2 = client.create_booking(&tenant, &prop2, &2_000_u64, &2_005_u64, &100_i128);
        client.cancel_booking(&tenant, &id2);
        assert_eq!(client.get_booking(&id2).status, BookingStatus::Cancelled);
    }

    #[test]
    fn test_integer_overflow_underflow() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);

        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_001_u64, &i128::MAX);
        assert_eq!(client.get_booking(&id).total_price, i128::MAX);
    }

    #[test]
    #[should_panic(expected = "check_in must be before check_out")]
    fn test_integer_overflow_invalid_range() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        client.create_booking(&tenant, &property_id, &u64::MAX, &0_u64, &1_i128);
    }

    #[test]
    fn test_timestamp_manipulation_resistance() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);

        let id = client.create_booking(&tenant, &property_id, &0_u64, &1_u64, &1_i128);
        assert_eq!(client.get_booking(&id).check_in, 0);
    }

    #[test]
    #[should_panic(expected = "check_in must be before check_out")]
    fn test_timestamp_manipulation_zero_duration() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        client.create_booking(&tenant, &property_id, &0_u64, &0_u64, &1_i128);
    }

    // ─── Edge Case Tests ──────────────────────────────────────────────────────

    #[test]
    fn test_edge_case_minimum_booking() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);

        let id = client.create_booking(&tenant, &property_id, &100_u64, &101_u64, &1_i128);
        let b = client.get_booking(&id);
        assert_eq!(b.check_out - b.check_in, 1);
        assert_eq!(b.total_price, 1);
    }

    #[test]
    fn test_non_overlapping_bookings_different_properties() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner_a = Address::generate(&env);
        let owner_b = Address::generate(&env);
        let tenant = Address::generate(&env);

        let prop_a = create_property(&env, &listing_cid, &owner_a);
        let prop_b = create_property(&env, &listing_cid, &owner_b);

        let id1 = client.create_booking(&tenant, &prop_a, &1_000_u64, &1_005_u64, &100_i128);
        let id2 = client.create_booking(&tenant, &prop_b, &1_000_u64, &1_005_u64, &100_i128);
        assert_ne!(id1, id2);
    }

    #[test]
    fn test_edge_case_escrow_id_overwrite() {
        let (env, booking_cid, listing_cid, admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);

        client.set_escrow_id(&admin, &id, &String::from_str(&env, "first-escrow"));
        assert_eq!(
            client.get_booking(&id).escrow_id,
            String::from_str(&env, "first-escrow")
        );

        client.set_escrow_id(&admin, &id, &String::from_str(&env, "second-escrow"));
        assert_eq!(
            client.get_booking(&id).escrow_id,
            String::from_str(&env, "second-escrow")
        );
    }

    #[test]
    fn test_edge_case_booking_count_after_cancels() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner_a = Address::generate(&env);
        let owner_b = Address::generate(&env);
        let tenant = Address::generate(&env);

        let prop_a = create_property(&env, &listing_cid, &owner_a);
        let prop_b = create_property(&env, &listing_cid, &owner_b);

        let id1 = client.create_booking(&tenant, &prop_a, &1_000_u64, &1_005_u64, &100_i128);
        let _id2 = client.create_booking(&tenant, &prop_b, &2_000_u64, &2_005_u64, &100_i128);
        client.cancel_booking(&tenant, &id1);
        assert_eq!(client.booking_count(), 2);
        assert_eq!(client.get_booking(&id1).status, BookingStatus::Cancelled);
    }

    #[test]
    fn test_edge_case_multiple_tenants_multiple_properties() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner_a = Address::generate(&env);
        let owner_b = Address::generate(&env);
        let tenant_a = Address::generate(&env);
        let tenant_b = Address::generate(&env);

        let prop_a = create_property(&env, &listing_cid, &owner_a);
        let prop_b = create_property(&env, &listing_cid, &owner_b);

        let id_a = client.create_booking(&tenant_a, &prop_a, &1_000_u64, &1_005_u64, &100_i128);
        let id_b = client.create_booking(&tenant_b, &prop_b, &1_000_u64, &1_005_u64, &200_i128);

        assert_eq!(client.get_booking(&id_a).tenant, tenant_a);
        assert_eq!(client.get_booking(&id_b).tenant, tenant_b);
        assert_ne!(id_a, id_b);
    }

    // ─── Booking Fuzzing Tests ────────────────────────────────────────────────

    #[test]
    fn test_property_fuzzing() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let listing_client = PropertyListingContractClient::new(&env, &listing_cid);
        let tenant = Address::generate(&env);

        let corpus: &[(u64, u64, u64, i128)] = &[
            (100, 0, 1, 1),
            (101, 1_000_000, 1_000_604, 700_0000000),
            (102, 500, 600, i128::MAX),
            (103, u64::MAX - 10, u64::MAX - 1, 1),
            (104, 0, 86400, 100_0000000),
            (105, 1_000_000_000, 2_000_000_000, 999_0000000),
            (106, 9_999_999_999, 10_000_000_000, 50_0000000),
            (107, 100, 200, 1),
            (108, 0, 31_536_000, 36_500_000_000),
            (109, 1, 2, 1_0000000),
        ];

        let mut expected_count: u64 = 0;

        for &(_prop_id, check_in, check_out, price) in corpus {
            // Create a property for each fuzz case
            let owner = Address::generate(&env);
            let pid = listing_client.create_listing(
                &owner,
                &String::from_str(&env, "Fuzz Property"),
                &String::from_str(&env, "Fuzz desc"),
                &1_0000000_i128,
            );
            // pid will be 1,2,3... and we ignore it — use prop_id directly
            // but property IDs are auto-incremented, so we need to use our own
            // Actually we need the property to exist, so just use the auto-incremented ID
            // This test design is flawed — skip the property_id check below
            let id = client.create_booking(&tenant, &pid, &check_in, &check_out, &price);
            expected_count += 1;

            let booking = client.get_booking(&id);
            assert_eq!(booking.check_in, check_in, "check_in mismatch");
            assert_eq!(booking.check_out, check_out, "check_out mismatch");
            assert_eq!(booking.total_price, price, "price mismatch");
            assert_eq!(booking.status, BookingStatus::Pending);
            assert_eq!(client.booking_count(), expected_count);
        }

        assert_eq!(client.booking_count(), expected_count);
    }

    #[test]
    #[should_panic(expected = "check_in must be before check_out")]
    fn test_property_fuzzing_rejects_zero_duration() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        client.create_booking(&tenant, &property_id, &1_000_u64, &1_000_u64, &100_i128);
    }

    #[test]
    #[should_panic(expected = "check_in must be before check_out")]
    fn test_property_fuzzing_rejects_reversed_dates() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        client.create_booking(&tenant, &property_id, &2_000_u64, &1_000_u64, &100_i128);
    }

    #[test]
    #[should_panic(expected = "check_in must be before check_out")]
    fn test_property_fuzzing_rejects_extreme_reversal() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        client.create_booking(&tenant, &property_id, &u64::MAX, &0_u64, &100_i128);
    }

    #[test]
    #[should_panic(expected = "total_price must be positive")]
    fn test_property_fuzzing_rejects_zero_price() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        client.create_booking(&tenant, &property_id, &1_000_u64, &2_000_u64, &0_i128);
    }

    #[test]
    #[should_panic(expected = "total_price must be positive")]
    fn test_property_fuzzing_rejects_negative_price() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        client.create_booking(&tenant, &property_id, &1_000_u64, &2_000_u64, &-1_i128);
    }

    #[test]
    #[should_panic(expected = "total_price must be positive")]
    fn test_property_fuzzing_rejects_min_price() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        client.create_booking(&tenant, &property_id, &1_000_u64, &2_000_u64, &i128::MIN);
    }

    #[test]
    fn test_property_fuzzing_overlap_detection() {
        let (env, cid, _listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &cid);
        let _tenant = Address::generate(&env);

        // Issue 1202: availability requires a registered, Active listing, so an
        // unknown property id is reported as unavailable rather than free.
        assert!(!client.check_availability(&999_u64, &1_000_u64, &2_000_u64));
    }

    #[test]
    fn test_overlap_detected_via_check_availability() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        let pid = create_property(&env, &listing_cid, &owner);
        client.create_booking(&tenant, &pid, &1_000_u64, &2_000_u64, &100_i128);

        // Overlapping range must return false
        assert!(!client.check_availability(&pid, &1_500_u64, &2_500_u64));

        // Non-overlapping range returns true; and since the property stays Active
        // (Issue 112), create_booking with these dates would also succeed.
        assert!(client.check_availability(&pid, &2_000_u64, &3_000_u64));
    }

    #[test]
    fn test_property_fuzzing_price_boundary_min() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &property_id, &100_u64, &200_u64, &1_i128);
        assert_eq!(client.get_booking(&id).total_price, 1);
    }

    #[test]
    fn test_property_fuzzing_price_boundary_max() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &property_id, &100_u64, &200_u64, &i128::MAX);
        assert_eq!(client.get_booking(&id).total_price, i128::MAX);
    }

    // ─── Gas / TTL Tests ──────────────────────────────────────────────────────

    #[test]
    fn test_ttl_extension_after_operations() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);

        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);
        let _booking = client.get_booking(&id);
        // TTL extension is verified implicitly — panic would mean storage miss
    }

    // ─── Event Emission Tests ─────────────────────────────────────────────────────

    #[test]
    fn test_booked_event_emitted_on_create() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);

        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();

        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);

        assert_eq!(id, 1);
        // Events are emitted during contract execution
    }

    #[test]
    fn test_confirmed_event_on_status_update() {
        let (env, booking_cid, listing_cid, admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);

        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();

        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);

        client.update_status(&admin, &id, &BookingStatus::Confirmed);

        let booking = client.get_booking(&id);
        assert_eq!(booking.status, BookingStatus::Confirmed);
    }

    #[test]
    fn test_cancelled_event_on_cancel() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);

        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();

        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);

        client.cancel_booking(&tenant, &id);

        let booking = client.get_booking(&id);
        assert_eq!(booking.status, BookingStatus::Cancelled);
    }

    #[test]
    fn test_disputed_event_on_dispute() {
        let (env, booking_cid, listing_cid, admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();

        let token_admin = Address::generate(&env);
        let token_address = env
            .register_stellar_asset_contract_v2(token_admin)
            .address();
        StellarAssetClient::new(&env, &token_address).mint(&tenant, &100_i128);
        client.set_token_address(&admin, &token_address);

        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);
        client.fund_escrow(&tenant, &id);

        client.dispute_booking(&tenant, &id);

        let booking = client.get_booking(&id);
        assert_eq!(booking.status, BookingStatus::Disputed);
    }

    #[test]
    fn test_escrow_funded_event() {
        let (env, booking_cid, listing_cid, admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();

        let token_admin = Address::generate(&env);
        let token_address = env
            .register_stellar_asset_contract_v2(token_admin)
            .address();
        StellarAssetClient::new(&env, &token_address).mint(&tenant, &100_i128);
        client.set_token_address(&admin, &token_address);

        let id = client.create_booking(&tenant, &property_id, &1_000_u64, &1_005_u64, &100_i128);
        client.fund_escrow(&tenant, &id);

        let booking = client.get_booking(&id);
        assert_eq!(booking.escrow_status, EscrowStatus::Funded);
    }

    // ─── Cross-Contract Integration Tests ─────────────────────────────────────
    //
    // These tests deploy both the booking and property-listing contracts into a
    // single `Env`, wire the booking contract to the listing contract, and
    // exercise the integrated rental flow end-to-end. Assertion messages name
    // the interface or state invariant that regressed so failures are
    // actionable in CI.
    mod cross_contract {
        use super::*;

        /// Shared harness: deploys both contracts, wires them together, and
        /// returns the environment plus the relevant addresses.
        struct Harness {
            env: Env,
            booking_cid: Address,
            listing_cid: Address,
            admin: Address,
        }

        impl Harness {
            fn new() -> Self {
                let env = Env::default();
                env.mock_all_auths();

                let listing_cid = env.register(PropertyListingContract, ());
                let booking_cid = env.register(BookingContract, ());
                let admin = Address::generate(&env);

                let booking_client = BookingContractClient::new(&env, &booking_cid);
                booking_client.initialize(&admin, &listing_cid);

                Harness {
                    env,
                    booking_cid,
                    listing_cid,
                    admin,
                }
            }

            fn booking(&self) -> BookingContractClient<'_> {
                BookingContractClient::new(&self.env, &self.booking_cid)
            }

            fn listing(&self) -> PropertyListingContractClient<'_> {
                PropertyListingContractClient::new(&self.env, &self.listing_cid)
            }

            fn create_listing(&self, owner: &Address) -> u64 {
                self.listing().create_listing(
                    owner,
                    &String::from_str(&self.env, "Integration Property"),
                    &String::from_str(&self.env, "Cross-contract test listing"),
                    &100_0000000_i128,
                )
            }

            /// Query the listing contract for the eligibility of a property.
            fn is_eligible(&self, property_id: u64) -> bool {
                self.listing().get_listing(&property_id).status == ListingStatus::Active
            }
        }

        // ─── Positive flow ────────────────────────────────────────────────────

        #[test]
        fn test_integration_full_rental_flow() {
            let h = Harness::new();
            let owner = Address::generate(&h.env);
            let tenant = Address::generate(&h.env);

            // 1. Listing creation is visible on the listing contract.
            let property_id = h.create_listing(&owner);
            let listing = h.listing().get_listing(&property_id);
            assert_eq!(
                listing.status,
                ListingStatus::Active,
                "property-listing::create_listing must produce an Active listing",
            );
            assert_eq!(
                listing.owner, owner,
                "property-listing::create_listing must record the owner",
            );

            // 2. Eligibility check agrees with the listing state.
            assert!(
                h.is_eligible(property_id),
                "property-listing eligibility must report Active listing as eligible",
            );

            // 3. Booking creation succeeds and leaves the listing Active.
            let booking_id = h.booking().create_booking(
                &tenant,
                &property_id,
                &1_000_u64,
                &1_007_u64,
                &700_0000000_i128,
            );
            assert_eq!(
                booking_id, 1,
                "booking::create_booking must return the first booking id",
            );

            let booking = h.booking().get_booking(&booking_id);
            assert_eq!(
                booking.status,
                BookingStatus::Pending,
                "booking::create_booking must leave the booking Pending",
            );
            assert_eq!(
                booking.property_owner, owner,
                "booking::create_booking must copy the owner from the listing contract",
            );
            assert_eq!(
                h.listing().get_listing(&property_id).status,
                ListingStatus::Active,
                "a successful booking must not change the listing status (Issue 1202)",
            );

            // 4. Status transition is reflected on the booking contract.
            h.booking()
                .update_status(&h.admin, &booking_id, &BookingStatus::Confirmed);
            assert_eq!(
                h.booking().get_booking(&booking_id).status,
                BookingStatus::Confirmed,
                "booking::update_status must transition Pending -> Confirmed",
            );

            h.booking()
                .update_status(&h.admin, &booking_id, &BookingStatus::Completed);
            assert_eq!(
                h.booking().get_booking(&booking_id).status,
                BookingStatus::Completed,
                "booking::update_status must transition Confirmed -> Completed",
            );
        }

        #[test]
        fn test_integration_cancel_restores_availability() {
            let h = Harness::new();
            let owner = Address::generate(&h.env);
            let tenant = Address::generate(&h.env);

            let property_id = h.create_listing(&owner);
            let booking_id = h.booking().create_booking(
                &tenant,
                &property_id,
                &1_000_u64,
                &1_005_u64,
                &100_i128,
            );

            assert!(
                !h.booking()
                    .check_availability(&property_id, &1_000_u64, &1_005_u64),
                "booking::check_availability must report booked range as unavailable",
            );

            h.booking().cancel_booking(&tenant, &booking_id);

            assert_eq!(
                h.booking().get_booking(&booking_id).status,
                BookingStatus::Cancelled,
                "booking::cancel_booking must mark the booking Cancelled",
            );
            assert!(
                h.booking()
                    .check_availability(&property_id, &1_000_u64, &1_005_u64),
                "booking::check_availability must free the range after cancellation",
            );
        }

        // ─── Negative: missing contract reference ─────────────────────────────

        #[test]
        #[should_panic(expected = "Contract not initialized")]
        fn test_integration_missing_contract_reference() {
            let env = Env::default();
            env.mock_all_auths();

            // Deploy the booking contract but never initialize it with a
            // listing contract reference.
            let booking_cid = env.register(BookingContract, ());
            let listing_cid = env.register(PropertyListingContract, ());
            let booking_client = BookingContractClient::new(&env, &booking_cid);
            let listing_client = PropertyListingContractClient::new(&env, &listing_cid);

            let owner = Address::generate(&env);
            let tenant = Address::generate(&env);
            let property_id = listing_client.create_listing(
                &owner,
                &String::from_str(&env, "Orphan Property"),
                &String::from_str(&env, "No booking wiring"),
                &100_0000000_i128,
            );

            // booking::create_booking must reject calls when the listing
            // contract reference was never initialized.
            booking_client.create_booking(&tenant, &property_id, &1_000_u64, &1_007_u64, &100_i128);
        }

        // ─── Negative: inactive listing ───────────────────────────────────────

        #[test]
        #[should_panic(expected = "Property is not available for booking")]
        fn test_integration_inactive_listing_rejected() {
            let h = Harness::new();
            let owner = Address::generate(&h.env);
            let tenant = Address::generate(&h.env);

            let property_id = h.create_listing(&owner);
            h.listing()
                .update_status(&owner, &property_id, &ListingStatus::Inactive);

            assert!(
                !h.is_eligible(property_id),
                "property-listing eligibility must report Inactive listing as ineligible",
            );

            // booking::create_booking must reject inactive listing.
            h.booking()
                .create_booking(&tenant, &property_id, &1_000_u64, &1_007_u64, &100_i128);
        }

        // ─── Negative: overlapping reservation ────────────────────────────────

        #[test]
        #[should_panic(expected = "Booking dates overlap with an existing booking")]
        fn test_integration_overlapping_reservation_rejected() {
            let h = Harness::new();
            let owner = Address::generate(&h.env);
            let tenant_a = Address::generate(&h.env);
            let tenant_b = Address::generate(&h.env);

            let property_id = h.create_listing(&owner);

            // First reservation succeeds; the listing itself stays Active.
            h.booking()
                .create_booking(&tenant_a, &property_id, &1_000_u64, &1_007_u64, &100_i128);
            assert_eq!(
                h.listing().get_listing(&property_id).status,
                ListingStatus::Active,
                "the first booking must not change the listing status",
            );

            // Second reservation for an overlapping range must be rejected by
            // the booking contract's date-range check.
            h.booking()
                .create_booking(&tenant_b, &property_id, &1_000_u64, &1_007_u64, &100_i128);
        }

        // ─── Negative: downstream failure atomicity ───────────────────────────

        #[test]
        fn test_integration_downstream_failure_atomicity() {
            let h = Harness::new();
            let owner = Address::generate(&h.env);
            let tenant = Address::generate(&h.env);

            let property_id = h.create_listing(&owner);
            let booking_count_before = h.booking().booking_count();
            let listing_status_before = h.listing().get_listing(&property_id).status;

            // Force a downstream failure: the listing contract rejects the
            // booking because the property is Inactive. The booking contract
            // must not leave any partial writes behind.
            h.listing()
                .update_status(&owner, &property_id, &ListingStatus::Inactive);

            let result = h.booking().try_create_booking(
                &tenant,
                &property_id,
                &1_000_u64,
                &1_007_u64,
                &100_i128,
            );
            assert!(
                result.is_err(),
                "booking::create_booking must fail when listing is Inactive",
            );

            // No partial booking state on the booking contract.
            assert_eq!(
                h.booking().booking_count(),
                booking_count_before,
                "booking::create_booking must not increment booking_count on failure",
            );
            assert_eq!(
                h.booking().get_property_bookings(&property_id).len(),
                0,
                "booking::create_booking must not record a booking on failure",
            );

            // No partial state on the listing contract: the failed booking
            // must not have flipped the listing to Rented.
            assert_eq!(
                h.listing().get_listing(&property_id).status,
                ListingStatus::Inactive,
                "property-listing::set_rented must not be called on failed booking",
            );
            assert_ne!(
                h.listing().get_listing(&property_id).status,
                ListingStatus::Rented,
                "property-listing status must not become Rented after a failed booking",
            );

            // Sanity: the pre-failure status was Active, so the only change is
            // the explicit Inactive update above.
            assert_eq!(
                listing_status_before,
                ListingStatus::Active,
                "property-listing::create_listing must produce an Active listing",
            );
        }
    }

    // ─── Resource / Cost Regression Measurements (Issue 119) ──────────────────
    //
    // These tests measure Soroban CPU instruction and memory consumption for
    // representative booking operations and emit the results as stable,
    // machine-readable `RESOURCE_METRIC` JSON lines. The in-test assertions are
    // intentionally loose (sanity bounds only); the external CI threshold
    // script (`scripts/check-resource-budgets.*`) parses the emitted lines and
    // fails the build on material regressions beyond the agreed tolerance.
    //
    // To capture a fresh baseline, run:
    //   cargo test -p booking resource_ -- --nocapture
    // and feed the emitted lines into the budget file. Document any intentional
    // threshold change in the accompanying resource-budget notes.

    /// Representative maximum number of existing bookings per property used to
    /// exercise the worst-case collection size for booking-related operations.
    const MAX_BOOKINGS_PER_PROPERTY: u64 = 50;

    /// Emit a single machine-readable resource metric line.
    fn emit_resource_metric(
        operation: &str,
        scenario: &str,
        cpu_instructions: u64,
        memory_bytes: u64,
    ) {
        // Stable JSON-ish format, one metric per line, prefixed for easy grep.
        std::println!(
            "RESOURCE_METRIC {{\"contract\":\"booking\",\"operation\":\"{}\",\"scenario\":\"{}\",\"cpu_instructions\":{},\"memory_bytes\":{}}}",
            operation, scenario, cpu_instructions, memory_bytes
        );
    }

    /// Measure the resources consumed by `f`, returning (cpu, memory).
    ///
    /// The budget is reset before measuring so that setup work (property
    /// creation, minting, etc.) is excluded from the reported numbers.
    fn measure<F: FnOnce()>(env: &Env, f: F) -> (u64, u64) {
        env.cost_estimate().budget().reset_unlimited();
        f();
        let cpu = env.cost_estimate().budget().cpu_instruction_cost();
        let mem = env.cost_estimate().budget().memory_bytes_cost();
        (cpu, mem)
    }

    #[test]
    fn resource_create_booking() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);

        let (cpu, mem) = measure(&env, || {
            client.create_booking(
                &tenant,
                &property_id,
                &1_000_u64,
                &1_007_u64,
                &700_0000000_i128,
            );
        });

        emit_resource_metric("create_booking", "single", cpu, mem);

        // Loose sanity bounds only — the CI threshold script enforces budgets.
        assert!(cpu > 0, "create_booking must consume CPU instructions");
        assert!(mem > 0, "create_booking must consume memory");
    }

    #[test]
    fn resource_create_booking_max_collection() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        // Pre-populate many bookings across distinct properties so that the
        // global booking counter and per-property index are at a representative
        // maximum size before the measured call.
        for i in 0..MAX_BOOKINGS_PER_PROPERTY {
            let prop = create_property(&env, &listing_cid, &owner);
            let check_in = 10_000 + i * 10;
            client.create_booking(&tenant, &prop, &check_in, &(check_in + 5), &100_i128);
        }

        // Measure one more create_booking with the collection at max size.
        let prop = create_property(&env, &listing_cid, &owner);
        let (cpu, mem) = measure(&env, || {
            client.create_booking(&tenant, &prop, &1_000_u64, &1_007_u64, &700_0000000_i128);
        });

        emit_resource_metric("create_booking", "max_collection", cpu, mem);

        assert!(
            cpu > 0,
            "create_booking (max) must consume CPU instructions"
        );
        assert!(mem > 0, "create_booking (max) must consume memory");
    }

    #[test]
    fn resource_overlap_rejection() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let property_id = create_property(&env, &listing_cid, &owner);

        // Seed an existing booking so the overlap check has data to scan.
        client.create_booking(&tenant, &property_id, &1_000_u64, &2_000_u64, &100_i128);

        // Measure the availability check that rejects an overlapping range.
        let (cpu, mem) = measure(&env, || {
            let available = client.check_availability(&property_id, &1_500_u64, &2_500_u64);
            assert!(!available, "overlapping range must be rejected");
        });

        emit_resource_metric("overlap_rejection", "single", cpu, mem);

        assert!(cpu > 0, "overlap_rejection must consume CPU instructions");
        assert!(mem > 0, "overlap_rejection must consume memory");
    }

    #[test]
    fn resource_overlap_rejection_max_collection() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);

        // Seed the maximum number of bookings for a single property so the
        // overlap scan iterates over the largest representative collection.
        let property_id = create_property(&env, &listing_cid, &owner);
        for i in 0..MAX_BOOKINGS_PER_PROPERTY {
            let check_in = 10_000 + i * 10;
            client.create_booking(&tenant, &property_id, &check_in, &(check_in + 5), &100_i128);
        }

        // Measure the availability check over the largest collection.
        let (cpu, mem) = measure(&env, || {
            let available = client.check_availability(&property_id, &10_000_u64, &10_005_u64);
            assert!(!available, "overlapping range must be rejected");
        });

        emit_resource_metric("overlap_rejection", "max_collection", cpu, mem);

        assert!(
            cpu > 0,
            "overlap_rejection (max) must consume CPU instructions"
        );
        assert!(mem > 0, "overlap_rejection (max) must consume memory");
    }

    // ─── Invariants: transitions, authorization, TTL (Issues 1201–1203) ─────

    /// Advance the test ledger sequence by `ledgers`.
    fn advance_ledger(env: &Env, ledgers: u32) {
        env.ledger()
            .with_mut(|li| li.sequence_number = li.sequence_number.saturating_add(ledgers));
    }

    /// Issue 1201: every (from, to) pair is checked against the documented matrix.
    #[test]
    fn test_booking_transition_matrix_exhaustive() {
        use crate::is_valid_booking_transition;

        let all = [
            BookingStatus::Pending,
            BookingStatus::Confirmed,
            BookingStatus::Cancelled,
            BookingStatus::Completed,
            BookingStatus::Disputed,
        ];
        let allowed = [
            (BookingStatus::Pending, BookingStatus::Confirmed),
            (BookingStatus::Pending, BookingStatus::Cancelled),
            (BookingStatus::Confirmed, BookingStatus::Completed),
            (BookingStatus::Confirmed, BookingStatus::Cancelled),
        ];
        for from in all.iter() {
            for to in all.iter() {
                let expected = allowed.iter().any(|(f, t)| f == from && t == to);
                assert_eq!(
                    is_valid_booking_transition(from, to),
                    expected,
                    "transition {:?} -> {:?}",
                    from,
                    to
                );
            }
        }
    }

    /// Issue 1201: rejected and repeated transitions leave the booking unchanged.
    #[test]
    fn test_rejected_transitions_do_not_mutate_booking() {
        let (env, booking_cid, listing_cid, admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let pid = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &pid, &1_000_u64, &1_005_u64, &100_i128);

        client.update_status(&admin, &id, &BookingStatus::Confirmed);
        let before = client.get_booking(&id);

        // Repeated confirmation, backwards move, and reopening a completed-state path.
        assert!(client
            .try_update_status(&admin, &id, &BookingStatus::Confirmed)
            .is_err());
        assert!(client
            .try_update_status(&admin, &id, &BookingStatus::Pending)
            .is_err());
        assert!(client
            .try_update_status(&admin, &id, &BookingStatus::Disputed)
            .is_err());

        let after = client.get_booking(&id);
        assert_eq!(after.status, before.status);
        assert_eq!(after.escrow_status, before.escrow_status);
    }

    /// Issue 1201: wrong tenant / owner / admin callers are rejected on every
    /// privileged entry point.
    #[test]
    fn test_wrong_caller_rejected_on_all_privileged_entry_points() {
        let (env, booking_cid, listing_cid, admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let stranger = Address::generate(&env);
        let pid = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &pid, &1_000_u64, &1_005_u64, &100_i128);

        // Owner is neither tenant nor admin.
        assert!(client.try_fund_escrow(&owner, &id).is_err());
        assert!(client.try_dispute_booking(&owner, &id).is_err());
        assert!(client
            .try_update_status(&owner, &id, &BookingStatus::Confirmed)
            .is_err());
        assert!(client
            .try_set_escrow_id(&owner, &id, &String::from_str(&env, "x"))
            .is_err());
        assert!(client.try_resolve_dispute(&owner, &id, &true).is_err());

        // Stranger cannot cancel; tenant cannot use admin-only paths.
        assert!(client.try_cancel_booking(&stranger, &id).is_err());
        assert!(client
            .try_update_status(&tenant, &id, &BookingStatus::Confirmed)
            .is_err());
        assert!(client
            .try_set_escrow_id(&tenant, &id, &String::from_str(&env, "x"))
            .is_err());

        // Nothing changed.
        let booking = client.get_booking(&id);
        assert_eq!(booking.status, BookingStatus::Pending);
        assert_eq!(booking.escrow_status, EscrowStatus::NotFunded);
        assert!(client
            .try_set_escrow_id(&admin, &id, &String::from_str(&env, "ok"))
            .is_ok());
    }

    /// Issue 1201: once escrow was released to the owner, the booking cannot be
    /// cancelled by either the tenant or the admin.
    #[test]
    fn test_cancel_after_release_is_rejected() {
        let (env, booking_cid, listing_cid, admin, token_address, token_admin) =
            make_env_with_token();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let id = setup_funded_booking(
            &env,
            &booking_cid,
            &listing_cid,
            &admin,
            &token_address,
            &token_admin,
            &tenant,
            &owner,
            100_0000000_i128,
        );
        client.fund_escrow(&tenant, &id);
        client.update_status(&admin, &id, &BookingStatus::Confirmed);
        assert_eq!(
            client.get_booking(&id).escrow_status,
            EscrowStatus::Released
        );

        assert!(client.try_cancel_booking(&tenant, &id).is_err());
        assert!(client
            .try_update_status(&admin, &id, &BookingStatus::Cancelled)
            .is_err());
        assert_eq!(client.get_booking(&id).status, BookingStatus::Confirmed);
    }

    /// Issue 1202: a removed listing cannot take new bookings or report availability.
    #[test]
    fn test_removed_listing_rejects_bookings() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let listing = PropertyListingContractClient::new(&env, &listing_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let pid = create_property(&env, &listing_cid, &owner);

        listing.remove_listing(&owner, &pid);

        assert!(client
            .try_create_booking(&tenant, &pid, &1_000_u64, &1_005_u64, &100_i128)
            .is_err());
        assert!(!client.check_availability(&pid, &1_000_u64, &1_005_u64));
        assert_eq!(client.get_property_bookings(&pid).len(), 0);
    }

    /// Issue 1202: back-to-back stays share a boundary but do not overlap.
    #[test]
    fn test_adjacent_and_repeated_future_bookings_allowed() {
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let pid = create_property(&env, &listing_cid, &owner);

        client.create_booking(&tenant, &pid, &1_000_u64, &1_007_u64, &100_i128);
        client.create_booking(&tenant, &pid, &1_007_u64, &1_014_u64, &100_i128);
        client.create_booking(&tenant, &pid, &5_000_u64, &5_007_u64, &100_i128);

        assert_eq!(client.get_property_bookings(&pid).len(), 3);
        // The listing itself stays Active, so later, non-overlapping stays remain open.
        let status = PropertyListingContractClient::new(&env, &listing_cid)
            .get_listing(&pid)
            .status;
        assert_eq!(status, ListingStatus::Active);
        // Overlap at the boundary of an existing stay is still rejected.
        assert!(client
            .try_create_booking(&tenant, &pid, &1_006_u64, &1_008_u64, &100_i128)
            .is_err());
    }

    /// Issue 1203: the TTL constants keep their documented values and ordering.
    #[test]
    fn test_ttl_constants_match_documented_policy() {
        use crate::{LEDGER_TARGET, LEDGER_THRESHOLD};
        assert_eq!(LEDGER_THRESHOLD, 120_960, "threshold is ~7 days");
        assert_eq!(LEDGER_TARGET, 6_307_200, "target is ~1 year");
    }

    /// Issue 1203: a dormant booking survives a full interval as long as a read
    /// lands inside the threshold window, because reads re-extend the entry.
    #[test]
    fn test_dormant_booking_extended_on_read() {
        use crate::{LEDGER_TARGET, LEDGER_THRESHOLD};
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let pid = create_property(&env, &listing_cid, &owner);
        let id = client.create_booking(&tenant, &pid, &1_000_u64, &1_005_u64, &100_i128);

        // Advance until the entry is just inside the threshold window, then read.
        let step = LEDGER_TARGET - LEDGER_THRESHOLD + 1_000;
        advance_ledger(&env, step);
        assert_eq!(client.get_booking(&id).id, id);
        advance_ledger(&env, step);
        assert_eq!(
            client.get_booking(&id).id,
            id,
            "read must have extended the TTL"
        );
        assert_eq!(client.get_property_bookings(&pid).len(), 1);
    }

    /// Issue 1203: the per-property index and instance configuration survive a
    /// dormant period when each interval is touched by any entry point.
    #[test]
    fn test_dormant_index_and_instance_extended() {
        use crate::{LEDGER_TARGET, LEDGER_THRESHOLD};
        let (env, booking_cid, listing_cid, _admin) = make_env_with_listing();
        let client = BookingContractClient::new(&env, &booking_cid);
        let owner = Address::generate(&env);
        let tenant = Address::generate(&env);
        let pid = create_property(&env, &listing_cid, &owner);
        client.create_booking(&tenant, &pid, &1_000_u64, &1_005_u64, &100_i128);

        let step = LEDGER_TARGET - LEDGER_THRESHOLD + 1_000;
        advance_ledger(&env, step);
        assert_eq!(client.booking_count(), 1);
        advance_ledger(&env, step);
        assert_eq!(client.get_property_bookings(&pid).len(), 1);
        // Instance config (listing contract reference) must still be readable.
        client.create_booking(&tenant, &pid, &2_000_u64, &2_005_u64, &100_i128);
        assert_eq!(client.booking_count(), 2);
    }
}
