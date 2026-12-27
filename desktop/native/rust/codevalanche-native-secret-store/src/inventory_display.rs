//! Public response fields only. Storage records stay in their owning modules.
use serde_json::{json, Value};

macro_rules! inventory_display {
    ($name:ident { $($member:ident: $ty:ty => $wire:literal),+ $(,)? }) => {
        pub(crate) struct $name {
            $(pub(crate) $member: $ty,)+
        }
        impl $name {
            pub(crate) fn into_json(self) -> Value {
                json!({ $($wire: self.$member),+ })
            }
        }
    };
}

inventory_display! {
    ConnectionWriteDisplay {
        ok: bool => "ok",
        connection: Value => "connection",
    }
}

pub(crate) fn connection_write(connection: Value) -> Value {
    ConnectionWriteDisplay { ok: true, connection }.into_json()
}

inventory_display! {
    ConnectionPrepareDisplay {
        ok: bool => "ok",
        connection_id: String => "connectionId",
        mutation_id: String => "mutationId",
        base_revision: u64 => "baseRevision",
        prepared_revision: u64 => "preparedRevision",
    }
}

inventory_display! {
    InventoryReference {
        uri: String => "uri",
        backend: String => "backend",
    }
}

inventory_display! {
    InventoryRow {
        provider_id: String => "providerId",
        env_var: String => "envVar",
        reference: Value => "ref",
        created_at: Option<String> => "createdAt",
    }
}

inventory_display! {
    InventoryDisplay {
        ok: bool => "ok",
        secrets: Vec<Value> => "secrets",
    }
}
