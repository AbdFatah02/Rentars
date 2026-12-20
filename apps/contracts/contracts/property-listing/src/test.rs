//! Unit tests for the PropertyListing contract.
//!
//! Coverage:
//!   Happy paths  — create, get, update, update_status, set_rented
//!   Error cases  — unauthorized, not-found, duplicate-id logic, invalid inputs
//!   Edge cases   — empty strings, boundary values, max price, single-char title
//!   Gas / TTL    — test_gas_optimization_validation

#[cfg(test)]
mod tests {
    use soroban_sdk::{testutils::Address as _, Address, Env, String};

    use crate::{ListingStatus, PropertyListingContract, PropertyListingContractClient};

    // ─── Helpers ─────────────────────────────────────────────────────────────

    /// Create a fresh environment with the contract registered.
    /// Returns (Env, contract_id) — callers create the client themselves so the
    /// borrow of `env` stays in the same scope.
    fn make_env() -> (Env, soroban_sdk::Address) {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register(PropertyListingContract, ());
        (env, contract_id)
    }

    // ─── Happy Path Tests ────────────────────────────────────────────────────

    /// Creating a listing returns ID 1 and stores the correct data.
    #[test]
    fn test_create_listing() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Mountain Cabin"),
            &String::from_str(&env, "Peaceful retreat in the Alps"),
            &50_0000000_i128,
        );

        assert_eq!(id, 1, "First listing should have ID 1");

        let listing = client.get_listing(&id);
        assert_eq!(listing.id, 1);
        assert_eq!(listing.owner, owner);
        assert_eq!(listing.title, String::from_str(&env, "Mountain Cabin"));
        assert_eq!(
            listing.description,
            String::from_str(&env, "Peaceful retreat in the Alps")
        );
        assert_eq!(listing.price_per_night, 50_0000000_i128);
        assert_eq!(listing.status, ListingStatus::Active);
    }

    /// IDs auto-increment: second listing gets ID 2.
    #[test]
    fn test_create_listing_increments_id() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        let id1 = client.create_listing(
            &owner,
            &String::from_str(&env, "House A"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );
        let id2 = client.create_listing(
            &owner,
            &String::from_str(&env, "House B"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );

        assert_eq!(id1, 1);
        assert_eq!(id2, 2);
        assert_eq!(client.listing_count(), 2);
    }

    /// get_listing returns the correct listing for a valid ID.
    #[test]
    fn test_get_listing() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "City Apartment"),
            &String::from_str(&env, "Modern flat in downtown"),
            &200_0000000_i128,
        );

        let listing = client.get_listing(&id);
        assert_eq!(listing.id, id);
        assert_eq!(listing.price_per_night, 200_0000000_i128);
        assert_eq!(listing.status, ListingStatus::Active);
    }

    /// Owner can update title, description, and price.
    #[test]
    fn test_update_listing() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Cozy Beach House"),
            &String::from_str(&env, "A lovely place by the sea"),
            &100_0000000_i128,
        );

        client.update_listing(
            &owner,
            &id,
            &String::from_str(&env, "Updated Beach House"),
            &String::from_str(&env, "Renovated with ocean view"),
            &150_0000000_i128,
        );

        let listing = client.get_listing(&id);
        assert_eq!(listing.title, String::from_str(&env, "Updated Beach House"));
        assert_eq!(
            listing.description,
            String::from_str(&env, "Renovated with ocean view")
        );
        assert_eq!(listing.price_per_night, 150_0000000_i128);
        // Status should be unchanged
        assert_eq!(listing.status, ListingStatus::Active);
    }

    /// Owner can change listing status to Inactive.
    #[test]
    fn test_update_status() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Cozy Beach House"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );

        client.update_status(&owner, &id, &ListingStatus::Inactive);

        let listing = client.get_listing(&id);
        assert_eq!(listing.status, ListingStatus::Inactive);
    }

    /// Owner can cycle through the documented valid transitions.
    #[test]
    fn test_update_status_valid_cycle() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Property"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );

        client.update_status(&owner, &id, &ListingStatus::Inactive);
        assert_eq!(client.get_listing(&id).status, ListingStatus::Inactive);

        client.update_status(&owner, &id, &ListingStatus::Active);
        assert_eq!(client.get_listing(&id).status, ListingStatus::Active);
    }

    /// `Rented` can no longer be written through any entry point (Issue 1204).
    #[test]
    #[should_panic(expected = "Rented is not a settable status")]
    fn test_update_status_rejects_rented() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Property"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );

        client.update_status(&owner, &id, &ListingStatus::Rented);
    }

    /// A repeated (self) transition is rejected and leaves the status unchanged.
    #[test]
    fn test_update_status_repeated_transition_rejected_and_unchanged() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Property"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );

        let result = client.try_update_status(&owner, &id, &ListingStatus::Active);
        assert!(result.is_err());
        assert_eq!(client.get_listing(&id).status, ListingStatus::Active);
    }

    /// Removed is terminal: no status change is accepted afterwards.
    #[test]
    fn test_removed_listing_is_terminal() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Property"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );
        client.remove_listing(&owner, &id);

        assert!(client
            .try_update_status(&owner, &id, &ListingStatus::Active)
            .is_err());
        assert!(client.try_unpause_listing(&owner, &id).is_err());
        assert!(client.try_pause_listing(&owner, &id).is_err());
        assert!(client
            .try_update_listing(
                &owner,
                &id,
                &String::from_str(&env, "Revived"),
                &String::from_str(&env, "desc"),
                &100_0000000_i128,
            )
            .is_err());
        assert_eq!(client.get_listing(&id).status, ListingStatus::Removed);
    }

    /// Exhaustively check the transition matrix over every (from, to) pair.
    #[test]
    fn test_transition_matrix_exhaustive() {
        use crate::is_allowed_transition;

        let all = [
            ListingStatus::Active,
            ListingStatus::Inactive,
            ListingStatus::Rented,
            ListingStatus::Removed,
        ];
        let allowed = [
            (ListingStatus::Active, ListingStatus::Inactive),
            (ListingStatus::Inactive, ListingStatus::Active),
            (ListingStatus::Rented, ListingStatus::Active),
            (ListingStatus::Active, ListingStatus::Removed),
            (ListingStatus::Inactive, ListingStatus::Removed),
            (ListingStatus::Rented, ListingStatus::Removed),
        ];
        for from in all.iter() {
            for to in all.iter() {
                let expected = allowed.iter().any(|(f, t)| f == from && t == to);
                assert_eq!(
                    is_allowed_transition(from, to),
                    expected,
                    "transition {:?} -> {:?}",
                    from,
                    to
                );
            }
        }
    }

    /// Titles longer than MAX_TITLE_LEN are rejected on create.
    #[test]
    #[should_panic(expected = "title exceeds maximum length")]
    fn test_create_listing_rejects_oversized_title() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);
        let title = String::from_bytes(&env, &[b'a'; 129]);
        client.create_listing(&owner, &title, &String::from_str(&env, "desc"), &1_i128);
    }

    /// Descriptions longer than MAX_DESCRIPTION_LEN are rejected on update.
    #[test]
    #[should_panic(expected = "description exceeds maximum length")]
    fn test_update_listing_rejects_oversized_description() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);
        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Property"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );
        let desc = String::from_bytes(&env, &[b'a'; 513]);
        client.update_listing(
            &owner,
            &id,
            &String::from_str(&env, "Property"),
            &desc,
            &1_i128,
        );
    }

    /// Invalid metadata leaves stored listing unchanged (atomic rejection).
    #[test]
    fn test_invalid_update_leaves_storage_unchanged() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);
        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Property"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );
        let before = client.get_listing(&id);

        assert!(client
            .try_update_listing(
                &owner,
                &id,
                &String::from_str(&env, "Property"),
                &String::from_str(&env, "desc"),
                &0_i128,
            )
            .is_err());

        let after = client.get_listing(&id);
        assert_eq!(before.price_per_night, after.price_per_night);
        assert_eq!(before.title, after.title);
    }

    /// Multiple owners can each have their own listings independently.
    #[test]
    fn test_multiple_owners_independent_listings() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner_a = Address::generate(&env);
        let owner_b = Address::generate(&env);

        let id_a = client.create_listing(
            &owner_a,
            &String::from_str(&env, "Owner A Property"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );
        let id_b = client.create_listing(
            &owner_b,
            &String::from_str(&env, "Owner B Property"),
            &String::from_str(&env, "desc"),
            &200_0000000_i128,
        );

        assert_ne!(id_a, id_b);
        assert_eq!(client.get_listing(&id_a).owner, owner_a);
        assert_eq!(client.get_listing(&id_b).owner, owner_b);
    }

    // ─── Error / Negative Tests ───────────────────────────────────────────────

    /// A non-owner cannot update a listing.
    #[test]
    #[should_panic(expected = "Unauthorized")]
    fn test_update_listing_unauthorized() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);
        let attacker = Address::generate(&env);

        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Cozy Beach House"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );

        // attacker tries to update owner's listing
        client.update_listing(
            &attacker,
            &id,
            &String::from_str(&env, "Hacked Title"),
            &String::from_str(&env, "Hacked desc"),
            &1_i128,
        );
    }

    /// A non-owner cannot change the status of a listing.
    #[test]
    #[should_panic(expected = "Unauthorized")]
    fn test_update_status_unauthorized() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);
        let attacker = Address::generate(&env);

        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Cozy Beach House"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );

        client.update_status(&attacker, &id, &ListingStatus::Inactive);
    }

    /// Getting a listing that does not exist panics.
    #[test]
    #[should_panic(expected = "Listing not found")]
    fn test_get_nonexistent_listing() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        client.get_listing(&9999);
    }

    /// Updating a listing that does not exist panics.
    #[test]
    #[should_panic(expected = "Listing not found")]
    fn test_update_nonexistent_listing() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let caller = Address::generate(&env);

        client.update_listing(
            &caller,
            &9999,
            &String::from_str(&env, "Title"),
            &String::from_str(&env, "Desc"),
            &100_i128,
        );
    }

    /// Creating a listing with zero price panics.
    #[test]
    #[should_panic(expected = "price_per_night must be positive")]
    fn test_create_listing_zero_price() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        client.create_listing(
            &owner,
            &String::from_str(&env, "Free House"),
            &String::from_str(&env, "desc"),
            &0_i128,
        );
    }

    /// Creating a listing with a negative price panics.
    #[test]
    #[should_panic(expected = "price_per_night must be positive")]
    fn test_create_listing_negative_price() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        client.create_listing(
            &owner,
            &String::from_str(&env, "Negative House"),
            &String::from_str(&env, "desc"),
            &-1_i128,
        );
    }

    /// Creating a listing with an empty title panics.
    #[test]
    #[should_panic(expected = "title must not be empty")]
    fn test_create_listing_empty_title() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        client.create_listing(
            &owner,
            &String::from_str(&env, ""),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );
    }

    /// Simulates "duplicate listing" — same owner creates two listings with identical data.
    /// The contract assigns distinct IDs (no deduplication by content).
    #[test]
    fn test_create_duplicate_listing() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        let id1 = client.create_listing(
            &owner,
            &String::from_str(&env, "Same Title"),
            &String::from_str(&env, "Same desc"),
            &100_0000000_i128,
        );
        let id2 = client.create_listing(
            &owner,
            &String::from_str(&env, "Same Title"),
            &String::from_str(&env, "Same desc"),
            &100_0000000_i128,
        );

        // Both are stored independently with unique IDs
        assert_ne!(
            id1, id2,
            "Duplicate content should still produce unique IDs"
        );
        assert_eq!(client.listing_count(), 2);
    }

    // ─── Edge Case Tests ──────────────────────────────────────────────────────

    /// Edge cases: boundary values and unusual but valid inputs.
    #[test]
    fn test_edge_cases() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        // Minimum valid price: 1 stroop
        let id_min_price = client.create_listing(
            &owner,
            &String::from_str(&env, "A"),
            &String::from_str(&env, ""),
            &1_i128,
        );
        let listing = client.get_listing(&id_min_price);
        assert_eq!(listing.price_per_night, 1_i128);

        // Single-character title is valid
        assert_eq!(listing.title, String::from_str(&env, "A"));

        // Empty description is valid
        assert_eq!(listing.description, String::from_str(&env, ""));

        // Maximum i128 price (boundary)
        let id_max_price = client.create_listing(
            &owner,
            &String::from_str(&env, "Max Price Property"),
            &String::from_str(&env, "desc"),
            &i128::MAX,
        );
        let listing_max = client.get_listing(&id_max_price);
        assert_eq!(listing_max.price_per_night, i128::MAX);

        // Listing count reflects both
        assert_eq!(client.listing_count(), 2);
    }

    /// Updating with the minimum valid price (1 stroop) succeeds.
    #[test]
    fn test_update_listing_minimum_price() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Cozy Beach House"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );

        client.update_listing(
            &owner,
            &id,
            &String::from_str(&env, "Cheap Stay"),
            &String::from_str(&env, "Budget option"),
            &1_i128,
        );

        assert_eq!(client.get_listing(&id).price_per_night, 1_i128);
    }

    /// Updating with zero price panics.
    #[test]
    #[should_panic(expected = "price_per_night must be positive")]
    fn test_update_listing_zero_price() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Cozy Beach House"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );

        client.update_listing(
            &owner,
            &id,
            &String::from_str(&env, "Title"),
            &String::from_str(&env, "desc"),
            &0_i128,
        );
    }

    /// Updating with an empty title panics.
    #[test]
    #[should_panic(expected = "title must not be empty")]
    fn test_update_listing_empty_title() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Cozy Beach House"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );

        client.update_listing(
            &owner,
            &id,
            &String::from_str(&env, ""),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );
    }

    /// listing_count returns 0 on a fresh contract.
    #[test]
    fn test_listing_count_starts_at_zero() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        assert_eq!(client.listing_count(), 0);
    }

    /// Listing count increments correctly across many listings.
    #[test]
    fn test_listing_count_many() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        for i in 1_u64..=10 {
            client.create_listing(
                &owner,
                &String::from_str(&env, "House"),
                &String::from_str(&env, "desc"),
                &100_0000000_i128,
            );
            assert_eq!(client.listing_count(), i);
        }
    }

    /// A listing's owner field is immutable through update_listing.
    #[test]
    fn test_update_does_not_change_owner() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Cozy Beach House"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );

        client.update_listing(
            &owner,
            &id,
            &String::from_str(&env, "New Title"),
            &String::from_str(&env, "New desc"),
            &999_0000000_i128,
        );

        assert_eq!(client.get_listing(&id).owner, owner);
    }

    // ─── Property Fuzzing Tests ───────────────────────────────────────────────

    /// Fuzz test: randomised string IDs (simulated via varied title/description
    /// content) and data hashes of varying lengths — valid inputs only.
    ///
    /// Tests a matrix of (title, description, price) combinations that must all
    /// succeed and round-trip correctly through the contract.
    #[test]
    fn test_property_fuzzing() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        // ── Valid input corpus ────────────────────────────────────────────
        // Each entry: (title, description, price)
        let corpus: &[(&str, &str, i128)] = &[
            // Single-char title, empty description, minimum price
            ("A", "", 1),
            // Short title, short description, typical price
            ("ab", "xy", 100_0000000),
            // 32-char hex-like title (simulates a data hash used as title)
            (
                "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
                "hash-based title",
                50_0000000,
            ),
            // 64-char hex string (full SHA-256 hex length) as description
            (
                "Property",
                "a3f1e2d4b5c6a3f1e2d4b5c6a3f1e2d4b5c6a3f1e2d4b5c6a3f1e2d4b5c6a3f1",
                200_0000000,
            ),
            // Unicode-safe ASCII title with spaces
            ("Beach House Near Ocean", "Lovely place", 75_0000000),
            // Maximum i128 price boundary
            ("Max Price", "desc", i128::MAX),
            // Price of exactly 1 stroop (minimum valid)
            ("Min Price", "desc", 1),
            // Long description (simulates a full data hash payload reference)
            (
                "Long Desc Property",
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                10_0000000,
            ),
            // Numeric-looking title
            ("1234567890", "numeric title", 999),
            // Title with special ASCII chars (valid in Soroban String)
            ("Prop-2024_v1", "versioned listing", 300_0000000),
        ];

        let mut expected_count: u64 = 0;

        for &(title_str, desc_str, price) in corpus {
            let id = client.create_listing(
                &owner,
                &String::from_str(&env, title_str),
                &String::from_str(&env, desc_str),
                &price,
            );
            expected_count += 1;

            // Round-trip: stored data must match what we sent
            let listing = client.get_listing(&id);
            assert_eq!(
                listing.title,
                String::from_str(&env, title_str),
                "title mismatch for input {:?}",
                title_str
            );
            assert_eq!(
                listing.description,
                String::from_str(&env, desc_str),
                "description mismatch for input {:?}",
                desc_str
            );
            assert_eq!(
                listing.price_per_night, price,
                "price mismatch for input {}",
                price
            );
            assert_eq!(listing.owner, owner);
            assert_eq!(listing.status, ListingStatus::Active);
            assert_eq!(
                client.listing_count(),
                expected_count,
                "listing_count mismatch after valid input"
            );
        }

        // Final sanity: total valid inputs created
        assert_eq!(client.listing_count(), expected_count);
    }

    /// Fuzz test: empty title must be rejected.
    #[test]
    #[should_panic(expected = "title must not be empty")]
    fn test_property_fuzzing_rejects_empty_title() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);
        client.create_listing(
            &owner,
            &String::from_str(&env, ""),
            &String::from_str(&env, "some desc"),
            &100_0000000_i128,
        );
    }

    /// Fuzz test: zero price must be rejected.
    #[test]
    #[should_panic(expected = "price_per_night must be positive")]
    fn test_property_fuzzing_rejects_zero_price() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);
        client.create_listing(
            &owner,
            &String::from_str(&env, "Valid Title"),
            &String::from_str(&env, "desc"),
            &0_i128,
        );
    }

    /// Fuzz test: negative price must be rejected.
    #[test]
    #[should_panic(expected = "price_per_night must be positive")]
    fn test_property_fuzzing_rejects_negative_price() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);
        client.create_listing(
            &owner,
            &String::from_str(&env, "Valid Title"),
            &String::from_str(&env, "desc"),
            &-1_i128,
        );
    }

    /// Fuzz test: i128::MIN price must be rejected.
    #[test]
    #[should_panic(expected = "price_per_night must be positive")]
    fn test_property_fuzzing_rejects_min_price() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);
        client.create_listing(
            &owner,
            &String::from_str(&env, "Valid Title"),
            &String::from_str(&env, "desc"),
            &i128::MIN,
        );
    }

    /// Fuzz test: update_listing with randomised valid title/description/price combos.
    ///
    /// Verifies that valid updates succeed and round-trip correctly.
    #[test]
    fn test_property_fuzzing_update() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        // Seed a listing to update
        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Original Title"),
            &String::from_str(&env, "Original desc"),
            &100_0000000_i128,
        );

        // Valid update corpus: (new_title, new_desc, new_price)
        let update_corpus: &[(&str, &str, i128)] = &[
            ("Updated A", "desc a", 1),
            ("Updated B", "desc b", i128::MAX),
            (
                "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
                "hash-title update",
                50_0000000,
            ),
            ("X", "", 999),
        ];

        for &(new_title, new_desc, new_price) in update_corpus {
            client.update_listing(
                &owner,
                &id,
                &String::from_str(&env, new_title),
                &String::from_str(&env, new_desc),
                &new_price,
            );
            let listing = client.get_listing(&id);
            assert_eq!(listing.title, String::from_str(&env, new_title));
            assert_eq!(listing.description, String::from_str(&env, new_desc));
            assert_eq!(listing.price_per_night, new_price);
        }
    }

    /// Fuzz test: update_listing with empty title must be rejected.
    #[test]
    #[should_panic(expected = "title must not be empty")]
    fn test_property_fuzzing_update_rejects_empty_title() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);
        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Original"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );
        client.update_listing(
            &owner,
            &id,
            &String::from_str(&env, ""),
            &String::from_str(&env, "desc"),
            &100_i128,
        );
    }

    /// Fuzz test: update_listing with zero price must be rejected.
    #[test]
    #[should_panic(expected = "price_per_night must be positive")]
    fn test_property_fuzzing_update_rejects_zero_price() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);
        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Original"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );
        client.update_listing(
            &owner,
            &id,
            &String::from_str(&env, "Title"),
            &String::from_str(&env, "desc"),
            &0_i128,
        );
    }

    /// Fuzz test: update_listing with negative price must be rejected.
    #[test]
    #[should_panic(expected = "price_per_night must be positive")]
    fn test_property_fuzzing_update_rejects_negative_price() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);
        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Original"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );
        client.update_listing(
            &owner,
            &id,
            &String::from_str(&env, "Title"),
            &String::from_str(&env, "desc"),
            &-500_i128,
        );
    }

    // ─── Resource / Cost Regression Measurements (Issue 119) ─────────────────
    //
    // These tests measure Soroban CPU instruction and memory consumption for
    // representative property-listing operations and emit one
    // `RESOURCE_METRIC {json}` line per measurement. The CI comparison script
    // (`scripts/check-resource-budget.sh`) parses those lines and fails the
    // build when a metric exceeds the configured budget.
    //
    // The measurements are fully reproducible: they use the in-memory Soroban
    // test host with a pinned toolchain and require no production credentials.
    //
    // To intentionally change a budget, update
    // `scripts/resource-budgets.json` and document the reason in
    // `docs/resource-budgets.md`.

    /// Maximum title length exercised by the resource tests (bytes).
    const MAX_TITLE_LEN: u32 = 128;
    /// Maximum description length exercised by the resource tests (bytes).
    const MAX_DESC_LEN: u32 = 512;

    /// Build a string of `len` ASCII bytes (all 'a') for max-size scenarios.
    fn max_len_string(env: &Env, len: u32) -> String {
        let mut buf = [b'a'; 512];
        let slice = &mut buf[..len as usize];
        String::from_bytes(env, slice)
    }

    /// Emit a single machine-readable resource metric line.
    fn emit_metric(operation: &str, cpu: u64, mem: u64) {
        // Keep the format stable and easy to parse from shell/CI.
        std::println!(
            "RESOURCE_METRIC {{\"contract\":\"property-listing\",\"operation\":\"{}\",\"cpu_instructions\":{},\"memory_bytes\":{}}}",
            operation, cpu, mem
        );
    }

    /// Measure a closure's resource usage and emit the metric.
    fn measure<F: FnOnce()>(env: &Env, operation: &str, f: F) {
        env.cost_estimate().budget().reset_unlimited();
        f();
        let cpu = env.cost_estimate().budget().cpu_instruction_cost();
        let mem = env.cost_estimate().budget().memory_bytes_cost();
        emit_metric(operation, cpu, mem);
    }

    /// Resource measurement: create a listing with typical-size fields.
    #[test]
    fn test_resource_create_listing() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        measure(&env, "create_listing", || {
            client.create_listing(
                &owner,
                &String::from_str(&env, "Mountain Cabin"),
                &String::from_str(&env, "Peaceful retreat in the Alps"),
                &50_0000000_i128,
            );
        });
    }

    /// Resource measurement: create a listing with maximum-size title/description.
    #[test]
    fn test_resource_create_listing_max_size() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        let title = max_len_string(&env, MAX_TITLE_LEN);
        let desc = max_len_string(&env, MAX_DESC_LEN);

        measure(&env, "create_listing_max_size", || {
            client.create_listing(&owner, &title, &desc, &50_0000000_i128);
        });
    }

    /// Resource measurement: update a listing with typical-size fields.
    #[test]
    fn test_resource_update_listing() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Cozy Beach House"),
            &String::from_str(&env, "A lovely place by the sea"),
            &100_0000000_i128,
        );

        measure(&env, "update_listing", || {
            client.update_listing(
                &owner,
                &id,
                &String::from_str(&env, "Updated Beach House"),
                &String::from_str(&env, "Renovated with ocean view"),
                &150_0000000_i128,
            );
        });
    }

    /// Resource measurement: update a listing with maximum-size title/description.
    #[test]
    fn test_resource_update_listing_max_size() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);

        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Cozy Beach House"),
            &String::from_str(&env, "A lovely place by the sea"),
            &100_0000000_i128,
        );

        let title = max_len_string(&env, MAX_TITLE_LEN);
        let desc = max_len_string(&env, MAX_DESC_LEN);

        measure(&env, "update_listing_max_size", || {
            client.update_listing(&owner, &id, &title, &desc, &150_0000000_i128);
        });
    }

    // ─── Authorization & TTL invariants (Issues 1203, 1204) ───────────────────

    /// Advance the test ledger sequence by `ledgers`.
    fn advance_ledger(env: &Env, ledgers: u32) {
        use soroban_sdk::testutils::Ledger;
        let current = env.ledger().sequence();
        env.ledger()
            .set_sequence_number(current.saturating_add(ledgers));
    }

    /// Issue 1204: every owner-controlled mutation rejects a non-owner and leaves
    /// the listing unchanged.
    #[test]
    fn test_every_mutation_rejects_non_owner() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);
        let forger = Address::generate(&env);
        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Owned"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );
        let before = client.get_listing(&id);

        assert!(client
            .try_update_listing(
                &forger,
                &id,
                &String::from_str(&env, "Forged"),
                &String::from_str(&env, "desc"),
                &1_i128,
            )
            .is_err());
        assert!(client
            .try_update_status(&forger, &id, &ListingStatus::Inactive)
            .is_err());
        assert!(client.try_pause_listing(&forger, &id).is_err());
        assert!(client.try_remove_listing(&forger, &id).is_err());

        client.pause_listing(&owner, &id);
        assert!(client.try_unpause_listing(&forger, &id).is_err());

        let after = client.get_listing(&id);
        assert_eq!(after.owner, before.owner);
        assert_eq!(after.title, before.title);
        assert_eq!(after.status, ListingStatus::Inactive);
    }

    /// Issue 1204: the listing contract rejects a non-positive price on every
    /// write path, with the stored value unchanged.
    #[test]
    fn test_zero_and_negative_price_rejected_on_every_write() {
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);
        let title = String::from_str(&env, "Priced");
        let desc = String::from_str(&env, "desc");

        assert!(client
            .try_create_listing(&owner, &title, &desc, &0_i128)
            .is_err());
        assert!(client
            .try_create_listing(&owner, &title, &desc, &-1_i128)
            .is_err());
        assert_eq!(client.listing_count(), 0);

        let id = client.create_listing(&owner, &title, &desc, &50_0000000_i128);
        assert!(client
            .try_update_listing(&owner, &id, &title, &desc, &0_i128)
            .is_err());
        assert_eq!(client.get_listing(&id).price_per_night, 50_0000000_i128);
    }

    /// Issue 1203: a listing that is read inside the threshold window survives a
    /// full extension interval without any owner activity.
    #[test]
    fn test_dormant_listing_extended_on_read() {
        use crate::{LEDGER_TARGET, LEDGER_THRESHOLD};
        let (env, cid) = make_env();
        let client = PropertyListingContractClient::new(&env, &cid);
        let owner = Address::generate(&env);
        let id = client.create_listing(
            &owner,
            &String::from_str(&env, "Dormant"),
            &String::from_str(&env, "desc"),
            &100_0000000_i128,
        );

        let step = LEDGER_TARGET - LEDGER_THRESHOLD + 1_000;
        advance_ledger(&env, step);
        assert_eq!(client.get_listing(&id).id, id);
        advance_ledger(&env, step);
        assert_eq!(
            client.get_listing(&id).id,
            id,
            "read must have extended the TTL"
        );
        assert_eq!(client.listing_count(), 1);
    }
}
