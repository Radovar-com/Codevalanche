use super::{catalog, details, evidence, projection, ModelsService, Selection};
use crate::Context;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    sync::{atomic::Ordering, Arc},
    time::{Duration, Instant},
};

impl ModelsService {
    // Reuse only a current Claude qualification. A miss qualifies just its CLI.
    pub(super) fn selected_claude_proofs(
        &self,
        ctx: &Context,
        epoch: u64,
        generation: &str,
    ) -> BTreeMap<String, Value> {
        #[cfg(feature = "qualification")]
        let proof = details::selected_claude_harness_proof(
            ctx,
            self.inventory_cache
                .current_claude_qualification(ctx, epoch, generation),
        );
        #[cfg(not(feature = "qualification"))]
        let proof = details::selected_claude_harness_proof(ctx);
        BTreeMap::from([("claude-code".into(), proof)])
    }

    /// The full catalog is busy qualifying other CLIs. Join its per-server
    /// discovery and run the same protocol and executable checks privately.
    /// A partial answer must never be published or used for account rebinding.
    pub(super) fn local_claude_selection(
        &self,
        ctx: &Context,
        selected: Selection<'_>,
        epoch: u64,
        generation: &str,
    ) -> Option<Value> {
        let (connection, model) = selected.local_claude?;
        let driver = selected.driver;
        let settings = evidence::Settings::load(ctx);
        let mut declarations = self.shipped()?.clone();
        catalog::overlay(ctx, &mut declarations);
        let def = declarations["providers"]
            .as_array()?
            .iter()
            .find(|d| d["id"] == driver)?;
        let config = settings.config(driver);
        if !settings.ready
            || !evidence::is_local(def)
            || evidence::activation(def, &config) != "enabled"
        {
            return None;
        }
        self.local_catalogs.begin(
            ctx,
            def,
            &config,
            generation,
            epoch,
            Arc::clone(&self.generation),
            true,
        );
        let mut answer = self.local_catalogs.read(
            ctx,
            driver,
            generation,
            epoch,
            Instant::now() + Duration::from_millis(200),
        )?;
        if !answer.settled || answer.metadata["state"] != "fresh" {
            return None;
        }
        // The protocol probe checks the first concrete ID in its own live
        // response. Verify this exact model even when the server lists many.
        answer.models.retain(|row| row["rawId"] == model);
        if answer.models.is_empty() {
            return None;
        }
        let observed = evidence::observe(
            ctx,
            &settings,
            def,
            &declarations,
            true,
            true,
            None,
            false,
            Some(answer),
        );
        let proofs = self.selected_claude_proofs(ctx, epoch, generation);
        let payload = projection::models(
            ctx,
            &settings,
            &[observed],
            &declarations,
            false,
            None,
            Some(proofs),
        );
        let exact = payload["models"].as_array()?.iter().any(|row| {
            let choice = &row["modelChoice"];
            choice["driverId"] == driver
                && choice["connectionId"] == connection
                && choice["modelId"] == model
                && choice["harnessId"] == "claude-code"
        });
        (exact
            && ctx.secret_authority_current()
            && self.generation.load(Ordering::Acquire) == epoch
            && evidence::generation(ctx) == generation)
            .then_some(payload)
    }
}
