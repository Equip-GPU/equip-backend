-- Baseline schema for EQUIP (squashed migration history, ADR-90).
-- Creates the `equip` application schema, roles, grants and row-level security in their current form.
-- Its journal timestamp equals the last migration applied before the squash, so databases that already
-- hold that history skip it; a new database applies it once. Later migrations follow as usual.
CREATE SCHEMA "equip";
--> statement-breakpoint
CREATE TABLE "equip"."admin_users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_address" "bytea" NOT NULL,
	"role" text NOT NULL,
	"disabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admin_users_role_check" CHECK (role in ('viewer', 'operator', 'finance')),
	CONSTRAINT "admin_users_wallet_len" CHECK (octet_length(wallet_address) = 20)
);
--> statement-breakpoint
CREATE TABLE "equip"."auth_nonces" (
	"nonce" text PRIMARY KEY NOT NULL,
	"wallet_address" "bytea" NOT NULL,
	"chain_id" integer NOT NULL,
	"domain" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"ip_hash" "bytea",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_nonces_wallet_len" CHECK (octet_length(wallet_address) = 20),
	CONSTRAINT "auth_nonces_expiry_after_issue" CHECK (expires_at > issued_at)
);
--> statement-breakpoint
CREATE TABLE "equip"."eligibility_attestations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"statement_version" text NOT NULL,
	"country_code" text,
	"attested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "eligibility_country_len" CHECK (country_code is null or char_length(country_code) = 2)
);
--> statement-breakpoint
CREATE TABLE "equip"."idempotency_keys" (
	"scope" text NOT NULL,
	"key" text NOT NULL,
	"request_hash" "bytea" NOT NULL,
	"status_code" integer,
	"response" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_keys_scope_key_pk" PRIMARY KEY("scope","key")
);
--> statement-breakpoint
CREATE TABLE "equip"."sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" "bytea" NOT NULL,
	"chain_id" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"idle_expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"ua_hash" "bytea",
	"ip_hash" "bytea",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_token_hash_len" CHECK (octet_length(token_hash) = 32)
);
--> statement-breakpoint
CREATE TABLE "equip"."user_ssh_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"algorithm" text NOT NULL,
	"public_key" text NOT NULL,
	"fingerprint" text NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_ssh_keys_algorithm_check" CHECK (algorithm in ('ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa'))
);
--> statement-breakpoint
CREATE TABLE "equip"."users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_address" "bytea" NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"blocked_reason" text,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_status_check" CHECK (status in ('active', 'blocked')),
	CONSTRAINT "users_wallet_address_len" CHECK (octet_length(wallet_address) = 20)
);
--> statement-breakpoint
CREATE TABLE "equip"."availability_snapshots" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"sku_id" uuid NOT NULL,
	"available_units" integer,
	"total_units" integer,
	"observed_at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "availability_source_check" CHECK (source in ('provider_api', 'mock')),
	CONSTRAINT "availability_nonnegative" CHECK (available_units is null or available_units >= 0)
);
--> statement-breakpoint
CREATE TABLE "equip"."providers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"onchain_provider_id" "bytea" NOT NULL,
	"slug" text NOT NULL,
	"display_name" text NOT NULL,
	"adapter" text NOT NULL,
	"mode" text NOT NULL,
	"supply_model" text NOT NULL,
	"payout_address" "bytea" NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"metadata_uri" text,
	"sla" jsonb,
	"capabilities" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "providers_adapter_check" CHECK (adapter in ('simulated', 'runpod', 'direct_host')),
	CONSTRAINT "providers_mode_check" CHECK (mode in ('mock', 'sandbox', 'live')),
	CONSTRAINT "providers_supply_model_check" CHECK (supply_model in ('reseller', 'direct_usdg')),
	CONSTRAINT "providers_status_check" CHECK (status in ('active', 'paused', 'deactivated')),
	CONSTRAINT "providers_payout_len" CHECK (octet_length(payout_address) = 20),
	CONSTRAINT "providers_onchain_id_len" CHECK (octet_length(onchain_provider_id) = 32),
	CONSTRAINT "providers_simulated_is_mock" CHECK (adapter <> 'simulated' or mode = 'mock')
);
--> statement-breakpoint
CREATE TABLE "equip"."sku_price_history" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"sku_id" uuid NOT NULL,
	"price" numeric(78,0) NOT NULL,
	"effective_at" timestamp with time zone NOT NULL,
	"tx_hash" "bytea",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "equip"."skus" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"onchain_sku_id" "bytea" NOT NULL,
	"provider_id" uuid NOT NULL,
	"provider_offering_ref" text NOT NULL,
	"gpu_model" text NOT NULL,
	"vram_gb" integer NOT NULL,
	"vcpu" integer NOT NULL,
	"ram_gb" integer NOT NULL,
	"storage" text NOT NULL,
	"network" text NOT NULL,
	"region_code" text NOT NULL,
	"price_per_unit_hour" numeric(78,0) NOT NULL,
	"provider_cost_per_hour" numeric(78,0),
	"buffer_bps" integer DEFAULT 0 NOT NULL,
	"max_units_per_order" integer NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"onchain_synced_block" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skus_status_check" CHECK (status in ('draft', 'active', 'paused', 'retired')),
	CONSTRAINT "skus_price_positive" CHECK (price_per_unit_hour > 0),
	CONSTRAINT "skus_units_positive" CHECK (max_units_per_order between 1 and 64),
	CONSTRAINT "skus_onchain_id_len" CHECK (octet_length(onchain_sku_id) = 32)
);
--> statement-breakpoint
CREATE TABLE "equip"."token_prices" (
	"token_id" uuid NOT NULL,
	"price_usd" numeric(38, 18) NOT NULL,
	"source" text NOT NULL,
	"round_id" text,
	"observed_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "token_prices_token_id_observed_at_pk" PRIMARY KEY("token_id","observed_at"),
	CONSTRAINT "token_prices_positive" CHECK (price_usd > 0),
	CONSTRAINT "token_prices_source_check" CHECK (source in ('mock', 'chainlink', 'verified_alternative'))
);
--> statement-breakpoint
CREATE TABLE "equip"."tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chain_id" integer NOT NULL,
	"address" "bytea" NOT NULL,
	"symbol" text NOT NULL,
	"name" text NOT NULL,
	"decimals" smallint NOT NULL,
	"kind" text NOT NULL,
	"supports_scaled_ui" boolean DEFAULT false NOT NULL,
	"payment_enabled" boolean DEFAULT false NOT NULL,
	"collateral_enabled" boolean DEFAULT false NOT NULL,
	"price_feed" "bytea",
	"status" text DEFAULT 'disabled' NOT NULL,
	"verification" jsonb,
	"simulated" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tokens_kind_check" CHECK (kind in ('stablecoin', 'stock_token')),
	CONSTRAINT "tokens_status_check" CHECK (status in ('enabled', 'disabled', 'issuer_paused')),
	CONSTRAINT "tokens_decimals_range" CHECK (decimals between 0 and 36),
	CONSTRAINT "tokens_address_len" CHECK (octet_length(address) = 20)
);
--> statement-breakpoint
CREATE TABLE "equip"."admission_reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"sku_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"units" integer NOT NULL,
	"duration_seconds" integer NOT NULL,
	"max_price" numeric(78,0) NOT NULL,
	"float_reserved" numeric(78,0),
	"status" text DEFAULT 'reserved' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"release_after" timestamp with time zone NOT NULL,
	"order_id" uuid,
	"status_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admission_reservations_status_check" CHECK (status in ('reserved', 'permit_issued', 'order_detected', 'consumed', 'provisioning', 'expired', 'released', 'cancelled', 'reconciliation_required')),
	CONSTRAINT "admission_reservations_units_positive" CHECK (units > 0)
);
--> statement-breakpoint
CREATE TABLE "equip"."disputes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reason" text NOT NULL,
	"evidence_hash" "bytea",
	"status" text DEFAULT 'Opened' NOT NULL,
	"proposal_refund" numeric(78,0),
	"proposal_by" uuid,
	"resolved_refund" numeric(78,0),
	"resolution_tx" "bytea",
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "disputes_status_check" CHECK (status in ('Opened', 'UnderReview', 'ProposalPending', 'ResolvedBuyer', 'ResolvedProvider', 'ResolvedSplit'))
);
--> statement-breakpoint
CREATE TABLE "equip"."escrow_releases" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"gross" numeric(78,0) NOT NULL,
	"provider_net" numeric(78,0) NOT NULL,
	"fee" numeric(78,0) NOT NULL,
	"periods" integer DEFAULT 0 NOT NULL,
	"tx_hash" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"block_time" timestamp with time zone NOT NULL,
	"canonical" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "escrow_releases_split" CHECK (gross = provider_net + fee)
);
--> statement-breakpoint
CREATE TABLE "equip"."health_checks" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"instance_id" uuid NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"classification" text NOT NULL,
	"provider_status" text,
	"probe_ok" boolean,
	"latency_ms" integer,
	CONSTRAINT "health_checks_class_check" CHECK (classification in ('healthy', 'instance_failure', 'provider_api_outage', 'rpc_or_network_outage', 'ambiguous'))
);
--> statement-breakpoint
CREATE TABLE "equip"."instance_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"instance_id" uuid,
	"order_id" uuid,
	"type" text NOT NULL,
	"payload" jsonb,
	"correlation_id" text,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "equip"."instances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"provider_id" uuid NOT NULL,
	"provider_instance_id" text,
	"managed_name" text NOT NULL,
	"status" text DEFAULT 'Requested' NOT NULL,
	"region" text,
	"access" jsonb,
	"ssh_key_fingerprint" text,
	"running_at" timestamp with time zone,
	"terminated_at" timestamp with time zone,
	"last_healthy_at" timestamp with time zone,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "instances_status_check" CHECK (status in ('Requested', 'Creating', 'CreateUncertain', 'CreateFailed', 'Booting', 'Running', 'BootTimeout', 'Unhealthy', 'Terminating', 'Terminated', 'TerminateFailed', 'OrphanCandidate', 'Unmanaged'))
);
--> statement-breakpoint
CREATE TABLE "equip"."order_intents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"quote_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"reservation_id" uuid,
	"permit_id" uuid,
	"ssh_key_id" uuid NOT NULL,
	"access_key_commitment" "bytea" NOT NULL,
	"refund_preference" text DEFAULT 'wallet' NOT NULL,
	"status" text DEFAULT 'AwaitingSignature' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_intents_refund_pref_check" CHECK (refund_preference in ('wallet', 'repay')),
	CONSTRAINT "order_intents_status_check" CHECK (status in ('AwaitingSignature', 'Submitted', 'Abandoned', 'Failed', 'Escrowed'))
);
--> statement-breakpoint
CREATE TABLE "equip"."order_permits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"reservation_id" uuid NOT NULL,
	"chain_id" integer NOT NULL,
	"verifying_contract" "bytea" NOT NULL,
	"schema" text NOT NULL,
	"nonce" numeric(78,0) NOT NULL,
	"signer" "bytea",
	"typed_data_hash" "bytea",
	"signature" "bytea",
	"message" jsonb,
	"expires_at" timestamp with time zone NOT NULL,
	"used_block" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "equip"."orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chain_id" integer NOT NULL,
	"escrow_address" "bytea" NOT NULL,
	"onchain_order_id" numeric(78,0) NOT NULL,
	"intent_id" uuid,
	"reservation_id" uuid,
	"buyer_address" "bytea" NOT NULL,
	"user_id" uuid,
	"sku_id" uuid,
	"onchain_sku_id" "bytea" NOT NULL,
	"provider_id" uuid,
	"units" integer NOT NULL,
	"hours" integer NOT NULL,
	"price_per_unit_hour" numeric(78,0) NOT NULL,
	"amount" numeric(78,0) NOT NULL,
	"fee_bps" integer NOT NULL,
	"payout_address" "bytea" NOT NULL,
	"treasury_address" "bytea" NOT NULL,
	"supply_model" text,
	"source" text NOT NULL,
	"token_in" "bytea",
	"permit_nonce" numeric(78,0),
	"access_key_commitment" "bytea",
	"refund_to_credit" boolean DEFAULT false NOT NULL,
	"status" text NOT NULL,
	"created_block" bigint NOT NULL,
	"created_block_hash" "bytea" NOT NULL,
	"created_tx" "bytea" NOT NULL,
	"created_at_chain" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"effective_end" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"billed" numeric(78,0),
	"released_total" numeric(78,0) DEFAULT 0 NOT NULL,
	"refunded_total" numeric(78,0) DEFAULT 0 NOT NULL,
	"finality" text DEFAULT 'soft' NOT NULL,
	"canonical" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "orders_status_check" CHECK (status in ('Pending', 'Active', 'Cancelled', 'Stopped', 'Completed', 'Disputed', 'Resolved')),
	CONSTRAINT "orders_source_check" CHECK (source in ('direct', 'router', 'credit')),
	CONSTRAINT "orders_finality_check" CHECK (finality in ('soft', 'safe', 'final')),
	CONSTRAINT "orders_released_refunded_bound" CHECK (released_total + refunded_total <= amount),
	CONSTRAINT "orders_totals_nonnegative" CHECK (released_total >= 0 and refunded_total >= 0),
	CONSTRAINT "orders_billed_bound" CHECK (billed is null or (billed >= 0 and billed <= amount))
);
--> statement-breakpoint
CREATE TABLE "equip"."payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"intent_id" uuid,
	"order_id" uuid,
	"user_id" uuid,
	"kind" text NOT NULL,
	"chain_id" integer NOT NULL,
	"tx_hash" "bytea" NOT NULL,
	"from_address" "bytea",
	"tx_nonce" bigint,
	"status" text NOT NULL,
	"block_number" bigint,
	"block_hash" "bytea",
	"confirmations" integer DEFAULT 0 NOT NULL,
	"failure_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payments_kind_check" CHECK (kind in ('approval', 'order', 'stop', 'cancel', 'dispute', 'repay')),
	CONSTRAINT "payments_status_check" CHECK (status in ('AwaitingApproval', 'ApprovalSubmitted', 'AwaitingSignature', 'Submitted', 'Rejected', 'Confirming', 'Replaced', 'Dropped', 'Confirmed', 'Reverted', 'Finalized', 'Reorged', 'Failed'))
);
--> statement-breakpoint
CREATE TABLE "equip"."provisioning_intents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"step" text NOT NULL,
	"status" text NOT NULL,
	"provjob_state" text DEFAULT 'Queued' NOT NULL,
	"provider_id" uuid NOT NULL,
	"provider_request_ref" text,
	"provider_instance_id" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"fencing_token" bigint DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provisioning_intents_status_check" CHECK (status in ('pending', 'in_progress', 'uncertain', 'done', 'failed')),
	CONSTRAINT "provisioning_intents_state_check" CHECK (provjob_state in ('Queued', 'Verifying', 'Compensating', 'IntentPersisted', 'LookingUp', 'AwaitingProvider', 'Creating', 'CreateUncertain', 'ProviderReady', 'ConfirmingOnChain', 'Done', 'RetryScheduled', 'Compensated', 'DeadLetter'))
);
--> statement-breakpoint
CREATE TABLE "equip"."quotes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"sku_id" uuid NOT NULL,
	"units" integer NOT NULL,
	"hours" integer NOT NULL,
	"method" text NOT NULL,
	"token_in_id" uuid,
	"slippage_bps" integer,
	"price_per_unit_hour" numeric(78,0) NOT NULL,
	"amount" numeric(78,0) NOT NULL,
	"fee_bps" integer NOT NULL,
	"billing_mode" text NOT NULL,
	"token_amount_estimate" numeric(78,0),
	"max_amount_in" numeric(78,0),
	"min_usdg_out" numeric(78,0),
	"swap_provider" text,
	"swap_target" "bytea",
	"swap_calldata" "bytea",
	"price_impact_bps" integer,
	"blockers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quotes_method_check" CHECK (method in ('usdg', 'stock', 'credit')),
	CONSTRAINT "quotes_billing_mode_check" CHECK (billing_mode in ('hourly', 'minute')),
	CONSTRAINT "quotes_units_range" CHECK (units between 1 and 64),
	CONSTRAINT "quotes_hours_range" CHECK (hours between 1 and 8760),
	CONSTRAINT "quotes_amount_exact" CHECK (amount = price_per_unit_hour * units * hours),
	CONSTRAINT "quotes_fee_range" CHECK (fee_bps between 0 and 10000)
);
--> statement-breakpoint
CREATE TABLE "equip"."refunds" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"amount" numeric(78,0) NOT NULL,
	"reason" text NOT NULL,
	"destination" text DEFAULT 'wallet' NOT NULL,
	"tx_hash" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"block_time" timestamp with time zone NOT NULL,
	"canonical" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "refunds_reason_check" CHECK (reason in ('user_stop', 'provider_failure', 'start_timeout', 'provisioning_failure', 'dispute', 'expiry')),
	CONSTRAINT "refunds_destination_check" CHECK (destination in ('wallet', 'repay'))
);
--> statement-breakpoint
CREATE TABLE "equip"."alerts" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"severity" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"details" jsonb NOT NULL,
	"occurrences" integer DEFAULT 1 NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"acknowledged_by" uuid,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "alerts_severity_check" CHECK (severity in ('info', 'warning', 'critical'))
);
--> statement-breakpoint
CREATE TABLE "equip"."audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"reason" text,
	"correlation_id" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_log_actor_type_check" CHECK (actor_type in ('user', 'admin', 'worker', 'system'))
);
--> statement-breakpoint
CREATE TABLE "equip"."chain_blocks" (
	"chain_id" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"block_hash" "bytea" NOT NULL,
	"parent_hash" "bytea" NOT NULL,
	"block_time" timestamp with time zone NOT NULL,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"canonical" boolean DEFAULT true NOT NULL,
	CONSTRAINT "chain_blocks_chain_id_block_number_block_hash_pk" PRIMARY KEY("chain_id","block_number","block_hash")
);
--> statement-breakpoint
CREATE TABLE "equip"."chain_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"block_hash" "bytea" NOT NULL,
	"tx_hash" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"address" "bytea" NOT NULL,
	"event_name" text NOT NULL,
	"args" jsonb NOT NULL,
	"canonical" boolean DEFAULT true NOT NULL,
	"invalidated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "equip"."feature_flags" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "equip"."float_accounts" (
	"provider_id" uuid PRIMARY KEY NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"exposure_cap" numeric(78,0) NOT NULL,
	"safety_buffer" numeric(78,0) NOT NULL,
	"low_balance_threshold" numeric(78,0) DEFAULT 0 NOT NULL,
	"owner" text NOT NULL,
	"status" text DEFAULT 'disabled' NOT NULL,
	"approval_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "float_accounts_status_check" CHECK (status in ('active', 'disabled', 'paused'))
);
--> statement-breakpoint
CREATE TABLE "equip"."float_ledger_entries" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"provider_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount" numeric(78,0) NOT NULL,
	"sign" smallint NOT NULL,
	"order_id" uuid,
	"reservation_id" uuid,
	"evidence_ref" text,
	"reason" text,
	"status" text DEFAULT 'posted' NOT NULL,
	"created_by" text NOT NULL,
	"approved_by" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "float_ledger_kind_check" CHECK (kind in ('top_up', 'reserve', 'release_reserve', 'commit', 'release_commit', 'provider_cost', 'escrow_revenue', 'refund_exposure', 'adjustment')),
	CONSTRAINT "float_ledger_sign_check" CHECK (sign in (-1, 1)),
	CONSTRAINT "float_ledger_amount_nonnegative" CHECK (amount >= 0),
	CONSTRAINT "float_ledger_status_check" CHECK (status in ('posted', 'pending_approval', 'rejected')),
	CONSTRAINT "float_ledger_dual_control" CHECK (kind not in ('top_up','adjustment') or status <> 'posted' or (approved_by is not null and approved_by <> created_by))
);
--> statement-breakpoint
CREATE TABLE "equip"."indexer_cursors" (
	"chain_id" integer NOT NULL,
	"stream" text NOT NULL,
	"block_number" bigint NOT NULL,
	"block_hash" "bytea",
	"paused" boolean DEFAULT false NOT NULL,
	"paused_reason" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "indexer_cursors_chain_id_stream_pk" PRIMARY KEY("chain_id","stream")
);
--> statement-breakpoint
CREATE TABLE "equip"."job_attempts" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"job_id" bigint NOT NULL,
	"attempt" integer NOT NULL,
	"fencing_token" bigint NOT NULL,
	"worker_id" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"outcome" text,
	"error" jsonb,
	CONSTRAINT "job_attempts_outcome_check" CHECK (outcome is null or outcome in ('succeeded','retry','dead','fenced','lease_lost','cancelled'))
);
--> statement-breakpoint
CREATE TABLE "equip"."jobs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"queue" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"priority" smallint DEFAULT 100 NOT NULL,
	"run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 8 NOT NULL,
	"locked_by" text,
	"lease_until" timestamp with time zone,
	"fencing_token" bigint DEFAULT 0 NOT NULL,
	"last_error" jsonb,
	"order_id" uuid,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "jobs_status_check" CHECK (status in ('pending', 'running', 'succeeded', 'dead', 'cancelled')),
	CONSTRAINT "jobs_attempts_nonnegative" CHECK (attempts >= 0 and max_attempts >= 1),
	CONSTRAINT "jobs_running_has_lease" CHECK (status <> 'running' or (locked_by is not null and lease_until is not null))
);
--> statement-breakpoint
CREATE TABLE "equip"."provider_balance_snapshots" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"provider_id" uuid NOT NULL,
	"balance" numeric(78,0) NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"source" text NOT NULL,
	"trusted" boolean NOT NULL,
	"evidence_ref" text,
	"observed_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_by" text,
	"approved_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_balance_source_check" CHECK (source in ('api', 'manual')),
	CONSTRAINT "provider_balance_manual_dual_control" CHECK (source <> 'manual' or trusted = false or (approved_by is not null and approved_by <> created_by))
);
--> statement-breakpoint
CREATE TABLE "equip"."rate_limit_buckets" (
	"key" text PRIMARY KEY NOT NULL,
	"tokens" integer NOT NULL,
	"capacity" integer NOT NULL,
	"refill_per_minute" integer NOT NULL,
	"refilled_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rate_limit_buckets_bounds" CHECK (tokens >= 0 and tokens <= capacity)
);
--> statement-breakpoint
CREATE TABLE "equip"."reconciliation_findings" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"run_id" bigint,
	"kind" text NOT NULL,
	"severity" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"order_id" uuid,
	"instance_id" uuid,
	"details" jsonb NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"auto_action" text,
	"resolved_by" uuid,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reconciliation_findings_kind_check" CHECK (kind in ('ORPHAN_INSTANCE', 'DUPLICATE_INSTANCE', 'MISSING_INSTANCE', 'RELEASE_LAG', 'EVENT_GAP', 'REORGED_ORDER', 'BALANCE_MISMATCH', 'RESERVATION_STUCK', 'SIGNER_NONCE_GAP', 'FLOAT_MISMATCH', 'UNMANAGED_RESOURCE', 'COMPENSATION_REQUIRED', 'SETTLEMENT_INVARIANT')),
	CONSTRAINT "reconciliation_findings_status_check" CHECK (status in ('open', 'auto_resolved', 'resolved', 'ignored')),
	CONSTRAINT "reconciliation_findings_severity_check" CHECK (severity in ('info', 'warning', 'critical'))
);
--> statement-breakpoint
CREATE TABLE "equip"."reconciliation_runs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"stats" jsonb
);
--> statement-breakpoint
CREATE TABLE "equip"."signer_attempts" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"intent_id" uuid NOT NULL,
	"tx_hash" "bytea" NOT NULL,
	"nonce" bigint NOT NULL,
	"raw_tx" "bytea",
	"max_fee_per_gas" numeric(78,0) NOT NULL,
	"broadcast_at" timestamp with time zone,
	"outcome" text DEFAULT 'signed' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signer_attempts_outcome_check" CHECK (outcome in ('signed', 'broadcast', 'mined', 'reverted', 'replaced', 'dropped', 'rejected'))
);
--> statement-breakpoint
CREATE TABLE "equip"."signer_intents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chain_id" integer NOT NULL,
	"signer" "bytea" NOT NULL,
	"purpose" text NOT NULL,
	"order_id" uuid,
	"idempotency_key" text NOT NULL,
	"to" "bytea" NOT NULL,
	"calldata" "bytea" NOT NULL,
	"nonce" bigint,
	"status" text DEFAULT 'Intent' NOT NULL,
	"final_tx_hash" "bytea",
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signer_intents_status_check" CHECK (status in ('Intent', 'NonceAssigned', 'Signed', 'Broadcast', 'Mined', 'Reverted', 'Replacing', 'Uncertain', 'Final')),
	CONSTRAINT "signer_intents_purpose_check" CHECK (purpose in ('confirmStart', 'cancelByProvisioner', 'stopByProvisioner', 'finalize', 'releaseMany'))
);
--> statement-breakpoint
CREATE TABLE "equip"."signer_nonces" (
	"chain_id" integer NOT NULL,
	"signer" "bytea" NOT NULL,
	"next_nonce" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signer_nonces_chain_id_signer_pk" PRIMARY KEY("chain_id","signer"),
	CONSTRAINT "signer_nonces_nonnegative" CHECK (next_nonce >= 0)
);
--> statement-breakpoint
CREATE TABLE "equip"."worker_heartbeats" (
	"worker_id" text PRIMARY KEY NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"version" text NOT NULL,
	"status" text NOT NULL,
	"details" jsonb,
	CONSTRAINT "worker_heartbeats_status_check" CHECK (status in ('running', 'draining', 'stopped'))
);
--> statement-breakpoint
ALTER TABLE "equip"."eligibility_attestations" ADD CONSTRAINT "eligibility_attestations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "equip"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "equip"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."user_ssh_keys" ADD CONSTRAINT "user_ssh_keys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "equip"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."availability_snapshots" ADD CONSTRAINT "availability_snapshots_sku_id_skus_id_fk" FOREIGN KEY ("sku_id") REFERENCES "equip"."skus"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."sku_price_history" ADD CONSTRAINT "sku_price_history_sku_id_skus_id_fk" FOREIGN KEY ("sku_id") REFERENCES "equip"."skus"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."skus" ADD CONSTRAINT "skus_provider_id_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "equip"."providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."token_prices" ADD CONSTRAINT "token_prices_token_id_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "equip"."tokens"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."admission_reservations" ADD CONSTRAINT "admission_reservations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "equip"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."admission_reservations" ADD CONSTRAINT "admission_reservations_sku_id_skus_id_fk" FOREIGN KEY ("sku_id") REFERENCES "equip"."skus"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."admission_reservations" ADD CONSTRAINT "admission_reservations_quote_id_quotes_id_fk" FOREIGN KEY ("quote_id") REFERENCES "equip"."quotes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."disputes" ADD CONSTRAINT "disputes_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "equip"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."disputes" ADD CONSTRAINT "disputes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "equip"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."escrow_releases" ADD CONSTRAINT "escrow_releases_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "equip"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."health_checks" ADD CONSTRAINT "health_checks_instance_id_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "equip"."instances"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."instance_events" ADD CONSTRAINT "instance_events_instance_id_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "equip"."instances"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."instance_events" ADD CONSTRAINT "instance_events_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "equip"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."instances" ADD CONSTRAINT "instances_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "equip"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."instances" ADD CONSTRAINT "instances_provider_id_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "equip"."providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."order_intents" ADD CONSTRAINT "order_intents_quote_id_quotes_id_fk" FOREIGN KEY ("quote_id") REFERENCES "equip"."quotes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."order_intents" ADD CONSTRAINT "order_intents_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "equip"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."order_intents" ADD CONSTRAINT "order_intents_reservation_id_admission_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "equip"."admission_reservations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."order_intents" ADD CONSTRAINT "order_intents_permit_id_order_permits_id_fk" FOREIGN KEY ("permit_id") REFERENCES "equip"."order_permits"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."order_intents" ADD CONSTRAINT "order_intents_ssh_key_id_user_ssh_keys_id_fk" FOREIGN KEY ("ssh_key_id") REFERENCES "equip"."user_ssh_keys"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."order_permits" ADD CONSTRAINT "order_permits_reservation_id_admission_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "equip"."admission_reservations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."orders" ADD CONSTRAINT "orders_intent_id_order_intents_id_fk" FOREIGN KEY ("intent_id") REFERENCES "equip"."order_intents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."orders" ADD CONSTRAINT "orders_reservation_id_admission_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "equip"."admission_reservations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."orders" ADD CONSTRAINT "orders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "equip"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."orders" ADD CONSTRAINT "orders_sku_id_skus_id_fk" FOREIGN KEY ("sku_id") REFERENCES "equip"."skus"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."orders" ADD CONSTRAINT "orders_provider_id_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "equip"."providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."payments" ADD CONSTRAINT "payments_intent_id_order_intents_id_fk" FOREIGN KEY ("intent_id") REFERENCES "equip"."order_intents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."payments" ADD CONSTRAINT "payments_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "equip"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."payments" ADD CONSTRAINT "payments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "equip"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."provisioning_intents" ADD CONSTRAINT "provisioning_intents_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "equip"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."provisioning_intents" ADD CONSTRAINT "provisioning_intents_provider_id_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "equip"."providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."quotes" ADD CONSTRAINT "quotes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "equip"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."quotes" ADD CONSTRAINT "quotes_sku_id_skus_id_fk" FOREIGN KEY ("sku_id") REFERENCES "equip"."skus"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."quotes" ADD CONSTRAINT "quotes_token_in_id_tokens_id_fk" FOREIGN KEY ("token_in_id") REFERENCES "equip"."tokens"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."refunds" ADD CONSTRAINT "refunds_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "equip"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."alerts" ADD CONSTRAINT "alerts_acknowledged_by_admin_users_id_fk" FOREIGN KEY ("acknowledged_by") REFERENCES "equip"."admin_users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."float_accounts" ADD CONSTRAINT "float_accounts_provider_id_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "equip"."providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."float_ledger_entries" ADD CONSTRAINT "float_ledger_entries_provider_id_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "equip"."providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."float_ledger_entries" ADD CONSTRAINT "float_ledger_entries_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "equip"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."float_ledger_entries" ADD CONSTRAINT "float_ledger_entries_reservation_id_admission_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "equip"."admission_reservations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."job_attempts" ADD CONSTRAINT "job_attempts_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "equip"."jobs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."provider_balance_snapshots" ADD CONSTRAINT "provider_balance_snapshots_provider_id_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "equip"."providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."reconciliation_findings" ADD CONSTRAINT "reconciliation_findings_run_id_reconciliation_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "equip"."reconciliation_runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."reconciliation_findings" ADD CONSTRAINT "reconciliation_findings_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "equip"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."reconciliation_findings" ADD CONSTRAINT "reconciliation_findings_instance_id_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "equip"."instances"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."reconciliation_findings" ADD CONSTRAINT "reconciliation_findings_resolved_by_admin_users_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "equip"."admin_users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."signer_attempts" ADD CONSTRAINT "signer_attempts_intent_id_signer_intents_id_fk" FOREIGN KEY ("intent_id") REFERENCES "equip"."signer_intents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "equip"."signer_intents" ADD CONSTRAINT "signer_intents_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "equip"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "admin_users_wallet_key" ON "equip"."admin_users" USING btree ("wallet_address");--> statement-breakpoint
CREATE INDEX "auth_nonces_expires_idx" ON "equip"."auth_nonces" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "eligibility_user_idx" ON "equip"."eligibility_attestations" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idempotency_expires_idx" ON "equip"."idempotency_keys" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_token_hash_key" ON "equip"."sessions" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "sessions_user_idx" ON "equip"."sessions" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "user_ssh_keys_user_fingerprint_key" ON "equip"."user_ssh_keys" USING btree ("user_id","fingerprint");--> statement-breakpoint
CREATE UNIQUE INDEX "users_wallet_address_key" ON "equip"."users" USING btree ("wallet_address");--> statement-breakpoint
CREATE INDEX "availability_sku_observed_idx" ON "equip"."availability_snapshots" USING btree ("sku_id","observed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "providers_onchain_id_key" ON "equip"."providers" USING btree ("onchain_provider_id");--> statement-breakpoint
CREATE UNIQUE INDEX "providers_slug_key" ON "equip"."providers" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "sku_price_history_sku_idx" ON "equip"."sku_price_history" USING btree ("sku_id","effective_at");--> statement-breakpoint
CREATE UNIQUE INDEX "skus_onchain_id_key" ON "equip"."skus" USING btree ("onchain_sku_id");--> statement-breakpoint
CREATE INDEX "skus_status_price_idx" ON "equip"."skus" USING btree ("status","price_per_unit_hour","id");--> statement-breakpoint
CREATE INDEX "skus_provider_idx" ON "equip"."skus" USING btree ("provider_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tokens_chain_address_key" ON "equip"."tokens" USING btree ("chain_id","address");--> statement-breakpoint
CREATE UNIQUE INDEX "admission_reservations_quote_key" ON "equip"."admission_reservations" USING btree ("quote_id");--> statement-breakpoint
CREATE INDEX "admission_reservations_active_idx" ON "equip"."admission_reservations" USING btree ("sku_id") WHERE status in ('reserved','permit_issued','order_detected','consumed','expired','cancelled','reconciliation_required');--> statement-breakpoint
CREATE INDEX "admission_reservations_user_status_idx" ON "equip"."admission_reservations" USING btree ("user_id","status");--> statement-breakpoint
CREATE INDEX "admission_reservations_release_idx" ON "equip"."admission_reservations" USING btree ("release_after") WHERE status in ('permit_issued','expired','cancelled');--> statement-breakpoint
CREATE UNIQUE INDEX "disputes_one_open_per_order" ON "equip"."disputes" USING btree ("order_id") WHERE status in ('Opened','UnderReview','ProposalPending');--> statement-breakpoint
CREATE UNIQUE INDEX "escrow_releases_tx_log_key" ON "equip"."escrow_releases" USING btree ("tx_hash","log_index");--> statement-breakpoint
CREATE INDEX "escrow_releases_order_idx" ON "equip"."escrow_releases" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "health_checks_instance_idx" ON "equip"."health_checks" USING btree ("instance_id","checked_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "instance_events_instance_idx" ON "equip"."instance_events" USING btree ("instance_id","occurred_at");--> statement-breakpoint
CREATE INDEX "instance_events_order_idx" ON "equip"."instance_events" USING btree ("order_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "instances_order_key" ON "equip"."instances" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "instances_provider_instance_key" ON "equip"."instances" USING btree ("provider_id","provider_instance_id");--> statement-breakpoint
CREATE INDEX "instances_status_idx" ON "equip"."instances" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "order_intents_quote_key" ON "equip"."order_intents" USING btree ("quote_id");--> statement-breakpoint
CREATE INDEX "order_intents_user_idx" ON "equip"."order_intents" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "order_permits_reservation_key" ON "equip"."order_permits" USING btree ("reservation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "order_permits_nonce_key" ON "equip"."order_permits" USING btree ("chain_id","verifying_contract","nonce");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_chain_escrow_onchain_key" ON "equip"."orders" USING btree ("chain_id","escrow_address","onchain_order_id");--> statement-breakpoint
CREATE INDEX "orders_buyer_created_idx" ON "equip"."orders" USING btree ("buyer_address","created_block" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "orders_user_created_idx" ON "equip"."orders" USING btree ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "orders_open_status_idx" ON "equip"."orders" USING btree ("status") WHERE status in ('Pending','Active','Disputed');--> statement-breakpoint
CREATE UNIQUE INDEX "payments_chain_tx_key" ON "equip"."payments" USING btree ("chain_id","tx_hash");--> statement-breakpoint
CREATE INDEX "payments_pending_idx" ON "equip"."payments" USING btree ("status") WHERE status in ('Submitted','Confirming');--> statement-breakpoint
CREATE UNIQUE INDEX "provisioning_intents_order_step_key" ON "equip"."provisioning_intents" USING btree ("order_id","step");--> statement-breakpoint
CREATE INDEX "quotes_user_idx" ON "equip"."quotes" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "quotes_unconsumed_expiry_idx" ON "equip"."quotes" USING btree ("expires_at") WHERE consumed_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "refunds_tx_log_key" ON "equip"."refunds" USING btree ("tx_hash","log_index");--> statement-breakpoint
CREATE INDEX "refunds_order_idx" ON "equip"."refunds" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "alerts_dedupe_open_key" ON "equip"."alerts" USING btree ("dedupe_key") WHERE resolved_at is null;--> statement-breakpoint
CREATE INDEX "audit_log_target_idx" ON "equip"."audit_log" USING btree ("target_type","target_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "chain_blocks_one_canonical" ON "equip"."chain_blocks" USING btree ("chain_id","block_number") WHERE canonical;--> statement-breakpoint
CREATE UNIQUE INDEX "chain_events_identity_key" ON "equip"."chain_events" USING btree ("chain_id","tx_hash","log_index");--> statement-breakpoint
CREATE INDEX "chain_events_block_idx" ON "equip"."chain_events" USING btree ("chain_id","block_number");--> statement-breakpoint
CREATE INDEX "float_ledger_provider_idx" ON "equip"."float_ledger_entries" USING btree ("provider_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "float_ledger_reserve_once" ON "equip"."float_ledger_entries" USING btree ("reservation_id","kind") WHERE reservation_id is not null and kind in ('reserve','release_reserve','commit');--> statement-breakpoint
CREATE INDEX "job_attempts_job_idx" ON "equip"."job_attempts" USING btree ("job_id");--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_dedupe_active_key" ON "equip"."jobs" USING btree ("queue","dedupe_key") WHERE status in ('pending','running');--> statement-breakpoint
CREATE INDEX "jobs_claim_idx" ON "equip"."jobs" USING btree ("queue","priority","run_at") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "jobs_lease_idx" ON "equip"."jobs" USING btree ("lease_until") WHERE status = 'running';--> statement-breakpoint
CREATE INDEX "jobs_order_idx" ON "equip"."jobs" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "provider_balance_latest_idx" ON "equip"."provider_balance_snapshots" USING btree ("provider_id","observed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "reconciliation_findings_open_key" ON "equip"."reconciliation_findings" USING btree ("dedupe_key") WHERE status = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "signer_attempts_tx_key" ON "equip"."signer_attempts" USING btree ("tx_hash");--> statement-breakpoint
CREATE INDEX "signer_attempts_intent_idx" ON "equip"."signer_attempts" USING btree ("intent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "signer_intents_idempotency_key" ON "equip"."signer_intents" USING btree ("idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "signer_intents_nonce_key" ON "equip"."signer_intents" USING btree ("chain_id","signer","nonce");--> statement-breakpoint
CREATE INDEX "signer_intents_signer_status_idx" ON "equip"."signer_intents" USING btree ("signer","status");
--> statement-breakpoint
-- ---- from roles grants rls ----
-- Roles, grants and row-level security for the `equip` schema (ARCHITECTURE.md §7.5, ADR-38).
--
-- Model: the browser never connects to PostgreSQL and the Supabase Data API exposes no EQUIP schema.
-- Services connect as the migration/service user and run every transaction with
-- `SET LOCAL ROLE <app role>`, so privileges and RLS are those of the NOLOGIN role below.
-- RLS is defense in depth against query bugs (a missing ownership filter); the API still enforces
-- ownership in the service layer. A compromised API process can set its own GUCs, so RLS is not a
-- substitute for server-side authorization.
--
-- Roles:
--   app_auth     SIWE nonces, users and sessions only (session lookup happens before a user is known)
--   app_api      user-owned rows filtered by app.user_id / app.wallet, catalog reads, admission writes
--   app_public   public catalog reads only
--   app_worker   operational tables (queue, provisioning, instances, signer, float, alerts); no chain-authoritative writes
--   app_indexer  chain-authoritative tables (orders mirror, releases, refunds, events, cursor) plus job enqueue
--   app_admin    read access for operations, audited writes to flags, findings, disputes proposals, float entries, job retry
-- Forward-only and idempotent for roles (roles are cluster-wide).

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['app_auth','app_api','app_public','app_worker','app_indexer','app_admin'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOINHERIT NOBYPASSRLS', r);
    END IF;
    -- Allow the connecting service/migration user to SET ROLE into the application roles.
    EXECUTE format('GRANT %I TO CURRENT_USER', r);
  END LOOP;
END $$;
--> statement-breakpoint

-- Lock the schema down: nothing for PUBLIC or the Supabase API roles (if they exist on this cluster).
REVOKE ALL ON SCHEMA equip FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA equip FROM PUBLIC;
--> statement-breakpoint
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA equip FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA equip FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA equip FROM %I', r);
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA equip TO app_auth, app_api, app_public, app_worker, app_indexer, app_admin;
--> statement-breakpoint

-- Permit nonces are allocated from a dedicated sequence (unique per verifying contract by constraint).
CREATE SEQUENCE IF NOT EXISTS equip.permit_nonce_seq AS bigint START WITH 1 MINVALUE 1;
--> statement-breakpoint

-- Aggregated reserved units per SKU for public availability (no user data exposed).
CREATE OR REPLACE VIEW equip.sku_reserved_units WITH (security_barrier = true) AS
  SELECT sku_id, COALESCE(SUM(units), 0)::int AS reserved_units
  FROM equip.admission_reservations
  WHERE status IN ('reserved','permit_issued','order_detected','consumed','expired','cancelled','reconciliation_required')
  GROUP BY sku_id;
--> statement-breakpoint

-- Enable RLS on every EQUIP table (deny by default for any role without a policy).
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'equip' LOOP
    EXECUTE format('ALTER TABLE equip.%I ENABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END $$;
--> statement-breakpoint

-- Helper: current request user and wallet from transaction-local settings.
CREATE OR REPLACE FUNCTION equip.current_user_id() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT NULLIF(current_setting('app.user_id', true), '')::uuid $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION equip.current_wallet() RETURNS bytea LANGUAGE sql STABLE AS
  $$ SELECT CASE WHEN current_setting('app.wallet', true) ~ '^[0-9a-f]{40}$' THEN decode(current_setting('app.wallet', true), 'hex') END $$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION equip.current_user_id(), equip.current_wallet() TO app_api, app_auth;
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- app_auth
-- ---------------------------------------------------------------------------------------------
GRANT SELECT, INSERT, UPDATE ON equip.auth_nonces TO app_auth;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON equip.users TO app_auth;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON equip.sessions TO app_auth;
--> statement-breakpoint
GRANT SELECT ON equip.admin_users TO app_auth;
--> statement-breakpoint
CREATE POLICY auth_all_nonces ON equip.auth_nonces FOR ALL TO app_auth USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY auth_all_users ON equip.users FOR ALL TO app_auth USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY auth_all_sessions ON equip.sessions FOR ALL TO app_auth USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY auth_read_admins ON equip.admin_users FOR SELECT TO app_auth USING (true);
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Catalog reads (app_public and app_api)
-- ---------------------------------------------------------------------------------------------
GRANT SELECT ON equip.providers, equip.skus, equip.availability_snapshots, equip.tokens, equip.token_prices, equip.sku_reserved_units TO app_public, app_api;
--> statement-breakpoint
CREATE POLICY catalog_read_providers ON equip.providers FOR SELECT TO app_public, app_api USING (status = 'active');
--> statement-breakpoint
CREATE POLICY catalog_read_skus ON equip.skus FOR SELECT TO app_public, app_api USING (status IN ('active','paused'));
--> statement-breakpoint
CREATE POLICY catalog_read_availability ON equip.availability_snapshots FOR SELECT TO app_public, app_api USING (true);
--> statement-breakpoint
CREATE POLICY catalog_read_tokens ON equip.tokens FOR SELECT TO app_public, app_api USING (true);
--> statement-breakpoint
CREATE POLICY catalog_read_token_prices ON equip.token_prices FOR SELECT TO app_public, app_api USING (true);
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- app_api: user-owned rows
-- ---------------------------------------------------------------------------------------------
GRANT SELECT ON equip.users TO app_api;
--> statement-breakpoint
CREATE POLICY api_own_user ON equip.users FOR SELECT TO app_api USING (id = equip.current_user_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON equip.user_ssh_keys TO app_api;
--> statement-breakpoint
CREATE POLICY api_own_ssh_keys ON equip.user_ssh_keys FOR ALL TO app_api USING (user_id = equip.current_user_id()) WITH CHECK (user_id = equip.current_user_id());
--> statement-breakpoint
GRANT SELECT, INSERT ON equip.eligibility_attestations TO app_api;
--> statement-breakpoint
CREATE POLICY api_own_attestations ON equip.eligibility_attestations FOR ALL TO app_api USING (user_id = equip.current_user_id()) WITH CHECK (user_id = equip.current_user_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON equip.quotes TO app_api;
--> statement-breakpoint
CREATE POLICY api_own_quotes ON equip.quotes FOR ALL TO app_api USING (user_id = equip.current_user_id()) WITH CHECK (user_id = equip.current_user_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON equip.admission_reservations TO app_api;
--> statement-breakpoint
CREATE POLICY api_own_reservations ON equip.admission_reservations FOR ALL TO app_api USING (user_id = equip.current_user_id()) WITH CHECK (user_id = equip.current_user_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON equip.order_permits TO app_api;
--> statement-breakpoint
CREATE POLICY api_own_permits ON equip.order_permits FOR ALL TO app_api
  USING (EXISTS (SELECT 1 FROM equip.admission_reservations r WHERE r.id = reservation_id AND r.user_id = equip.current_user_id()))
  WITH CHECK (EXISTS (SELECT 1 FROM equip.admission_reservations r WHERE r.id = reservation_id AND r.user_id = equip.current_user_id()));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON equip.order_intents TO app_api;
--> statement-breakpoint
CREATE POLICY api_own_intents ON equip.order_intents FOR ALL TO app_api USING (user_id = equip.current_user_id()) WITH CHECK (user_id = equip.current_user_id());
--> statement-breakpoint
GRANT SELECT, INSERT ON equip.payments TO app_api;
--> statement-breakpoint
CREATE POLICY api_own_payments ON equip.payments FOR ALL TO app_api USING (user_id = equip.current_user_id()) WITH CHECK (user_id = equip.current_user_id() AND status = 'Submitted');
--> statement-breakpoint
GRANT SELECT ON equip.orders TO app_api;
--> statement-breakpoint
CREATE POLICY api_own_orders ON equip.orders FOR SELECT TO app_api USING (user_id = equip.current_user_id() OR buyer_address = equip.current_wallet());
--> statement-breakpoint
GRANT SELECT ON equip.instances, equip.escrow_releases, equip.refunds TO app_api;
--> statement-breakpoint
CREATE POLICY api_own_instances ON equip.instances FOR SELECT TO app_api USING (EXISTS (SELECT 1 FROM equip.orders o WHERE o.id = order_id AND (o.user_id = equip.current_user_id() OR o.buyer_address = equip.current_wallet())));
--> statement-breakpoint
CREATE POLICY api_own_releases ON equip.escrow_releases FOR SELECT TO app_api USING (EXISTS (SELECT 1 FROM equip.orders o WHERE o.id = order_id AND (o.user_id = equip.current_user_id() OR o.buyer_address = equip.current_wallet())));
--> statement-breakpoint
CREATE POLICY api_own_refunds ON equip.refunds FOR SELECT TO app_api USING (EXISTS (SELECT 1 FROM equip.orders o WHERE o.id = order_id AND (o.user_id = equip.current_user_id() OR o.buyer_address = equip.current_wallet())));
--> statement-breakpoint
GRANT SELECT, INSERT ON equip.disputes TO app_api;
--> statement-breakpoint
CREATE POLICY api_own_disputes ON equip.disputes FOR ALL TO app_api USING (user_id = equip.current_user_id()) WITH CHECK (user_id = equip.current_user_id() AND status = 'Opened');
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON equip.idempotency_keys TO app_api, app_admin;
--> statement-breakpoint
CREATE POLICY api_own_idempotency ON equip.idempotency_keys FOR ALL TO app_api USING (scope = 'user:' || equip.current_user_id()::text) WITH CHECK (scope = 'user:' || equip.current_user_id()::text);
--> statement-breakpoint
-- Admission: row locks on the SKU and the provider float account (SELECT ... FOR UPDATE needs UPDATE privilege).
GRANT UPDATE (updated_at) ON equip.skus TO app_api;
--> statement-breakpoint
CREATE POLICY api_lock_skus ON equip.skus FOR UPDATE TO app_api USING (status = 'active') WITH CHECK (status = 'active');
--> statement-breakpoint
GRANT SELECT, UPDATE (updated_at) ON equip.float_accounts TO app_api;
--> statement-breakpoint
CREATE POLICY api_read_float_accounts ON equip.float_accounts FOR SELECT TO app_api USING (true);
--> statement-breakpoint
CREATE POLICY api_lock_float_accounts ON equip.float_accounts FOR UPDATE TO app_api USING (true) WITH CHECK (true);
--> statement-breakpoint
GRANT SELECT, INSERT ON equip.float_ledger_entries TO app_api;
--> statement-breakpoint
CREATE POLICY api_read_float_ledger ON equip.float_ledger_entries FOR SELECT TO app_api USING (true);
--> statement-breakpoint
CREATE POLICY api_insert_float_reserve ON equip.float_ledger_entries FOR INSERT TO app_api WITH CHECK (kind IN ('reserve','release_reserve') AND status = 'posted');
--> statement-breakpoint
GRANT SELECT ON equip.provider_balance_snapshots, equip.feature_flags TO app_api;
--> statement-breakpoint
CREATE POLICY api_read_balances ON equip.provider_balance_snapshots FOR SELECT TO app_api USING (true);
--> statement-breakpoint
CREATE POLICY api_read_flags ON equip.feature_flags FOR SELECT TO app_api USING (true);
--> statement-breakpoint
GRANT INSERT ON equip.jobs TO app_api;
--> statement-breakpoint
CREATE POLICY api_enqueue_jobs ON equip.jobs FOR INSERT TO app_api WITH CHECK (queue IN ('reservation', 'tx-watch') AND status = 'pending');
--> statement-breakpoint
GRANT INSERT ON equip.audit_log, equip.alerts TO app_api;
--> statement-breakpoint
CREATE POLICY api_insert_audit ON equip.audit_log FOR INSERT TO app_api WITH CHECK (actor_type IN ('user','system'));
--> statement-breakpoint
CREATE POLICY api_insert_alerts ON equip.alerts FOR INSERT TO app_api WITH CHECK (true);
--> statement-breakpoint
GRANT USAGE ON SEQUENCE equip.permit_nonce_seq TO app_api;
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- app_worker: operational tables (no writes to chain-authoritative tables)
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['jobs','job_attempts','worker_heartbeats','rate_limit_buckets','provisioning_intents','instances','instance_events',
    'health_checks','signer_nonces','signer_intents','signer_attempts','float_ledger_entries','provider_balance_snapshots','alerts',
    'reconciliation_runs','reconciliation_findings','availability_snapshots','admission_reservations','order_intents'] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON equip.%I TO app_worker', t);
    EXECUTE format('CREATE POLICY worker_all_%s ON equip.%I FOR ALL TO app_worker USING (true) WITH CHECK (true)', t, t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['orders','escrow_releases','refunds','disputes','providers','skus','float_accounts','order_permits',
    'user_ssh_keys','users','chain_events','indexer_cursors','feature_flags','tokens','token_prices'] LOOP
    EXECUTE format('GRANT SELECT ON equip.%I TO app_worker', t);
    EXECUTE format('CREATE POLICY worker_read_%s ON equip.%I FOR SELECT TO app_worker USING (true)', t, t);
  END LOOP;
END $$;
--> statement-breakpoint
GRANT INSERT ON equip.token_prices TO app_worker;
--> statement-breakpoint
CREATE POLICY worker_insert_token_prices ON equip.token_prices FOR INSERT TO app_worker WITH CHECK (true);
--> statement-breakpoint
GRANT DELETE ON equip.jobs, equip.job_attempts TO app_worker;
--> statement-breakpoint
-- Audit log is append-only for the worker.
GRANT SELECT, INSERT ON equip.audit_log TO app_worker;
--> statement-breakpoint
CREATE POLICY worker_audit_insert ON equip.audit_log FOR INSERT TO app_worker WITH CHECK (actor_type IN ('worker','system'));
--> statement-breakpoint
CREATE POLICY worker_audit_read ON equip.audit_log FOR SELECT TO app_worker USING (true);
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- app_indexer: chain-authoritative tables plus derived job enqueue and reservation transitions
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['chain_blocks','chain_events','indexer_cursors','orders','escrow_releases','refunds','payments','jobs','alerts',
    'reconciliation_findings','admission_reservations','order_permits','order_intents','disputes','instance_events'] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON equip.%I TO app_indexer', t);
    EXECUTE format('CREATE POLICY indexer_all_%s ON equip.%I FOR ALL TO app_indexer USING (true) WITH CHECK (true)', t, t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['users','skus','providers','float_accounts','instances','signer_intents'] LOOP
    EXECUTE format('GRANT SELECT ON equip.%I TO app_indexer', t);
    EXECUTE format('CREATE POLICY indexer_read_%s ON equip.%I FOR SELECT TO app_indexer USING (true)', t, t);
  END LOOP;
END $$;
--> statement-breakpoint
GRANT SELECT, INSERT ON equip.float_ledger_entries TO app_indexer;
--> statement-breakpoint
CREATE POLICY indexer_float_entries ON equip.float_ledger_entries FOR ALL TO app_indexer USING (true) WITH CHECK (kind IN ('release_reserve','commit','release_commit','escrow_revenue','refund_exposure'));
--> statement-breakpoint
GRANT INSERT ON equip.audit_log TO app_indexer;
--> statement-breakpoint
CREATE POLICY indexer_audit_insert ON equip.audit_log FOR INSERT TO app_indexer WITH CHECK (actor_type = 'worker');
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- app_admin: read most tables; audited writes only where ARCHITECTURE.md §7.5 allows. No escrow writes.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'equip' AND tablename NOT IN ('sessions','auth_nonces','idempotency_keys') LOOP
    EXECUTE format('GRANT SELECT ON equip.%I TO app_admin', t.tablename);
    EXECUTE format('CREATE POLICY admin_read_%s ON equip.%I FOR SELECT TO app_admin USING (true)', t.tablename, t.tablename);
  END LOOP;
END $$;
--> statement-breakpoint
GRANT SELECT ON equip.sku_reserved_units TO app_admin, app_worker, app_indexer;
--> statement-breakpoint
GRANT INSERT, UPDATE ON equip.feature_flags TO app_admin;
--> statement-breakpoint
CREATE POLICY admin_write_flags ON equip.feature_flags FOR ALL TO app_admin USING (true) WITH CHECK (true);
--> statement-breakpoint
GRANT UPDATE (status, resolved_by, resolved_at) ON equip.reconciliation_findings TO app_admin;
--> statement-breakpoint
CREATE POLICY admin_update_findings ON equip.reconciliation_findings FOR UPDATE TO app_admin USING (true) WITH CHECK (true);
--> statement-breakpoint
GRANT UPDATE (status, proposal_refund, proposal_by, updated_at) ON equip.disputes TO app_admin;
--> statement-breakpoint
CREATE POLICY admin_update_disputes ON equip.disputes FOR UPDATE TO app_admin USING (true) WITH CHECK (status IN ('UnderReview','ProposalPending'));
--> statement-breakpoint
GRANT INSERT, UPDATE (status, approved_by) ON equip.float_ledger_entries TO app_admin;
--> statement-breakpoint
CREATE POLICY admin_float_entries_insert ON equip.float_ledger_entries FOR INSERT TO app_admin WITH CHECK (kind IN ('top_up','adjustment') AND status = 'pending_approval');
--> statement-breakpoint
CREATE POLICY admin_float_entries_approve ON equip.float_ledger_entries FOR UPDATE TO app_admin USING (status = 'pending_approval') WITH CHECK (status IN ('posted','rejected'));
--> statement-breakpoint
GRANT INSERT ON equip.provider_balance_snapshots TO app_admin;
--> statement-breakpoint
CREATE POLICY admin_manual_balance ON equip.provider_balance_snapshots FOR INSERT TO app_admin WITH CHECK (source = 'manual' AND trusted = false);
--> statement-breakpoint
-- Manual balance records become trusted only after a second admin approves them (dual control).
GRANT UPDATE (trusted, approved_by) ON equip.provider_balance_snapshots TO app_admin;
--> statement-breakpoint
CREATE POLICY admin_manual_balance_approve ON equip.provider_balance_snapshots FOR UPDATE TO app_admin USING (source = 'manual' AND trusted = false) WITH CHECK (trusted = true AND approved_by IS NOT NULL AND approved_by <> created_by);
--> statement-breakpoint
GRANT INSERT, UPDATE (status, run_at, attempts, max_attempts, last_error, updated_at, locked_by, lease_until) ON equip.jobs TO app_admin;
--> statement-breakpoint
CREATE POLICY admin_retry_jobs ON equip.jobs FOR UPDATE TO app_admin USING (status = 'dead') WITH CHECK (status = 'pending');
--> statement-breakpoint
CREATE POLICY admin_enqueue_jobs ON equip.jobs FOR INSERT TO app_admin WITH CHECK (status = 'pending');
--> statement-breakpoint
GRANT UPDATE (acknowledged_by, resolved_at) ON equip.alerts TO app_admin;
--> statement-breakpoint
CREATE POLICY admin_ack_alerts ON equip.alerts FOR UPDATE TO app_admin USING (true) WITH CHECK (true);
--> statement-breakpoint
GRANT INSERT ON equip.audit_log TO app_admin;
--> statement-breakpoint
CREATE POLICY admin_insert_audit ON equip.audit_log FOR INSERT TO app_admin WITH CHECK (actor_type = 'admin');
--> statement-breakpoint

-- Sequences behind bigserial columns: nextval only.
GRANT USAGE ON ALL SEQUENCES IN SCHEMA equip TO app_api, app_worker, app_indexer, app_admin;
--> statement-breakpoint
REVOKE USAGE ON SEQUENCE equip.permit_nonce_seq FROM app_worker, app_indexer, app_admin;
--> statement-breakpoint
-- ---- from api returning grants ----
-- Forward-only fix found by the first run against real PostgreSQL (2026-12-01):
-- INSERT ... ON CONFLICT ... RETURNING needs SELECT on the arbiter/returned columns and an RLS SELECT
-- policy; ON CONFLICT DO UPDATE additionally needs UPDATE. app_api enqueues reservation/tx-watch jobs
-- and raises alerts during admission, so it gets the narrowest grants that make those statements work.

GRANT SELECT (id, queue, dedupe_key, status) ON equip.jobs TO app_api;
--> statement-breakpoint
CREATE POLICY api_read_enqueued_jobs ON equip.jobs FOR SELECT TO app_api USING (queue IN ('reservation', 'tx-watch'));
--> statement-breakpoint
GRANT SELECT (id, dedupe_key, resolved_at, occurrences), UPDATE (occurrences, last_seen_at, details) ON equip.alerts TO app_api;
--> statement-breakpoint
CREATE POLICY api_read_alert_dedupe ON equip.alerts FOR SELECT TO app_api USING (kind LIKE 'admission\_%');
--> statement-breakpoint
CREATE POLICY api_update_alert_dedupe ON equip.alerts FOR UPDATE TO app_api USING (kind LIKE 'admission\_%') WITH CHECK (kind LIKE 'admission\_%');
--> statement-breakpoint
-- ---- from api alert upsert columns ----
-- Forward-only fix verified against PostgreSQL 17.12 (2026-12-01): ON CONFLICT DO UPDATE on equip.alerts by
-- app_api also needs SELECT on the RLS policy column (kind) and on the updated target columns
-- (last_seen_at, details). Verified minimal set by reproducing the upsert as app_api in a rolled-back transaction.
GRANT SELECT (kind, last_seen_at, details) ON equip.alerts TO app_api;
--> statement-breakpoint
-- ---- from revoke public function execute ----
-- Phase 4 internal audit (4.5, finding P4-F-10, Low): PostgreSQL grants EXECUTE on new functions to PUBLIC by
-- default. Schema USAGE on equip is already revoked from PUBLIC (0001), so no other role could reach these
-- helpers, but defence in depth removes the PUBLIC grant explicitly. app_api and app_auth keep their explicit
-- EXECUTE grant from 0001; every RLS policy that calls these helpers is scoped TO app_api.
-- Forward-only and idempotent; applied migrations 0000-0003 are unchanged.
REVOKE EXECUTE ON FUNCTION equip.current_user_id(), equip.current_wallet() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION equip.current_user_id(), equip.current_wallet() TO app_api, app_auth;
--> statement-breakpoint
-- ---- from readiness admin read ----
-- Production finding (2026-12-05, Low, monitoring): /readyz ran its journal, heartbeat and cursor queries on the
-- pool without SET ROLE. The least-privilege API login has no direct table privilege (ADR-72/77), so every query
-- failed and readiness reported healthy dependencies as missing. The API now reads them as app_admin, which
-- already has SELECT on equip.worker_heartbeats and equip.indexer_cursors (0001). This grants app_admin
-- read-only access to the migration journal only; equip_meta.db_environment stays owner-only.
-- Forward-only and idempotent; applied migrations 0000-0004 are unchanged.
GRANT USAGE ON SCHEMA equip_meta TO app_admin;
--> statement-breakpoint
GRANT SELECT ON equip_meta.__drizzle_migrations TO app_admin;
--> statement-breakpoint
-- ---- from sku software ----
-- Pre-installed software per SKU, shown to buyers on listings and at checkout (2026-12-09). Nullable, no backfill:
-- the developer sets the value per SKU. Forward-only; 0000-0005 unchanged. app_api reads it through the existing
-- table-level SELECT grant on equip.skus.
ALTER TABLE "equip"."skus" ADD COLUMN "software" text;
--> statement-breakpoint
-- ---- from history read retired skus ----
-- The order history (role app_api) joins retired SKUs for the GPU name of past orders, but catalog_read_skus
-- only exposes active/paused rows. This adds read access to retired rows for app_api only. The public catalog
-- (app_public) is unchanged and the catalog queries keep filtering status = 'active'.
CREATE POLICY history_read_retired_skus ON equip.skus FOR SELECT TO app_api USING (status = 'retired');
--> statement-breakpoint
-- ---- from indexer prune chain blocks ----
-- Retention: the indexer prunes stored block headers far behind its own
-- cursor (apps/workers/src/modules/indexer.ts pruneBlocks). Headers are read only in the overlap window and for
-- reorg rewinds. The existing indexer_all_chain_blocks policy (FOR ALL) already covers DELETE; this adds the grant.
GRANT DELETE ON equip.chain_blocks TO app_indexer;
