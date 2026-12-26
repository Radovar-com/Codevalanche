use super::{
    endpoint_allowed, event, millis, read_store, save_refreshed, stamp, store_path, text,
    token_cancellable, unsaved, update, Cancellation, Context, Services, Value,
};

impl Services {
    pub(super) fn token_locked(
        c: &Context,
        id: &str,
        cancel: Option<(&Cancellation, &Cancellation)>,
        revoked_google_client: Option<&str>,
    ) -> Result<String, String> {
        if cancel.is_some_and(|(caller, _)| caller.is_cancelled()) {
            return Err("request_cancelled".into());
        }
        if !c.secret_authority_current() {
            return Err("unavailable".into());
        }
        let records = read_store(c).map_err(|_| "unavailable")?;
        let record = records.get(id).ok_or("needs_sign_in")?;
        if record["state"] == "needs_sign_in" {
            return Err("needs_sign_in".into());
        }
        if let Some(client) = revoked_google_client {
            if client.is_empty()
                || record["clientId"] != client
                || record["issuer"] != "https://accounts.google.com"
                || record["tokenEndpoint"] != "https://oauth2.googleapis.com/token"
                || text(&record["refreshToken"]).is_empty()
                || !endpoint_allowed(text(&record["tokenEndpoint"]), text(&record["resourceUrl"]))
            {
                return Err("unavailable".into());
            }
        }
        let key = (store_path(c), id.to_owned());
        let waiting = unsaved().get(&key).cloned();
        if let Some((replaced, tokens)) = waiting {
            // Only for the sign-in it renewed; a newer one or a removal wins.
            if record["refreshToken"] == replaced {
                save_refreshed(c, id, &tokens).map_err(|_| "unavailable")?;
                unsaved().remove(&key);
                return Self::token_locked(c, id, cancel, revoked_google_client);
            }
            unsaved().remove(&key);
        }
        let access = record["accessToken"].as_str();
        let expiry = millis(&record["expiresAt"]);
        let still_valid = access.filter(|_| expiry.is_none_or(|t| t > c.now_ms));
        if let Some(access) = access {
            if revoked_google_client.is_none() && expiry.is_none_or(|t| t - c.now_ms > 900000) {
                return Ok(access.into());
            }
        }
        let mark = || {
            update(c, |rs| {
                if let Some(r) = rs.get_mut(id) {
                    for k in ["accessToken", "refreshToken", "expiresAt"] {
                        r[k] = Value::Null
                    }
                    r["state"] = "needs_sign_in".into();
                    r["updatedAt"] = stamp(c.now_ms).into()
                }
            })
        };
        let refresh = text(&record["refreshToken"]);
        if refresh.is_empty() {
            if let Some(access) = still_valid {
                return Ok(access.into());
            }
            let _ = mark();
            return Err("needs_sign_in".into());
        }
        if !endpoint_allowed(text(&record["tokenEndpoint"]), text(&record["resourceUrl"])) {
            let _ = mark();
            return Err("needs_sign_in".into());
        }
        match token_cancellable(
            c,
            record,
            &[
                ("grant_type", "refresh_token"),
                ("refresh_token", refresh),
                ("resource", text(&record["resource"])),
            ],
            true,
            cancel.map(|(_, exchange)| exchange),
        ) {
            Ok(tokens) => {
                event(c, id, "refresh", "ok", Some("2xx"));
                if save_refreshed(c, id, &tokens).is_err() {
                    unsaved().insert((store_path(c), id.into()), (refresh.into(), tokens));
                    return Err("unavailable".into());
                }
                Ok(text(&tokens["accessToken"]).into())
            }
            Err(e) if e == "request_cancelled" => Err(e),
            Err(e) if e == "refresh_rejected" => {
                event(c, id, "refresh", "needs_sign_in", Some("4xx"));
                let _ = mark();
                Err("needs_sign_in".into())
            }
            Err(_) => {
                event(c, id, "refresh", "unavailable", None);
                if let Some(access) = still_valid {
                    Ok(access.into())
                } else {
                    Err("unavailable".into())
                }
            }
        }
    }
}
