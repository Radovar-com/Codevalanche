//! Serialize directly to the wire. Going through Value would lose lone UTF-16 units.
use super::{Address, Inventory, JsString, LaunchServer, ServerProcess};
use serde::{ser::SerializeMap, Serialize, Serializer};
#[cfg(test)]
use serde_json::{json, Value};

#[cfg(test)]
#[path = "../../../../../tests/contracts/local_service_probe.rs"]
mod probe;
#[cfg(test)]
mod tests;

#[cfg(test)]
pub(super) fn mutating() -> bool {
    probe::mutating()
}

trait Field: Serialize {
    #[cfg(test)]
    const OPTIONAL: bool = false;

    fn present(&self) -> bool {
        true
    }

    #[cfg(test)]
    fn schema() -> Value;
}

macro_rules! scalar {
    ($ty:ty, $shape:expr) => {
        impl Field for $ty {
            #[cfg(test)]
            fn schema() -> Value {
                $shape
            }
        }
    };
}

scalar!(&str, json!({"type":"string"}));
scalar!(&JsString, json!({"type":"string"}));
scalar!(bool, json!({"type":"boolean"}));
scalar!(u16, json!({"type":"integer","minimum":0,"maximum":u16::MAX}));
scalar!(u64, json!({"type":"integer","minimum":0}));
scalar!(&[u16], json!({"type":"array","items":u16::schema()}));

// Take the literal from the native declaration producer, without reading Rust text.
#[derive(Serialize)]
#[serde(transparent)]
struct Source(&'static str);
scalar!(Source, {
    let rows = super::parse_launch_servers(r#"{"configurations":[{"port":1}]}"#);
    json!({"const":rows[0].source})
});

impl<T: Field> Field for Option<T> {
    #[cfg(test)]
    const OPTIONAL: bool = true;

    fn present(&self) -> bool {
        self.is_some()
    }

    #[cfg(test)]
    fn schema() -> Value {
        T::schema()
    }
}

impl<T: Field> Field for Vec<T> {
    #[cfg(test)]
    fn schema() -> Value {
        json!({"type":"array","items":T::schema()})
    }
}

fn member<M: SerializeMap, T: Field>(map: &mut M, key: &'static str, field: &T) -> Result<(), M::Error> {
    if !field.present() {
        return Ok(());
    }
    #[cfg(test)]
    match probe::writing(key) {
        Some(probe::Fault::Rename) => return map.serialize_entry("_unexpected", field),
        Some(probe::Fault::Omit) => return Ok(()),
        Some(probe::Fault::Type) => return map.serialize_entry(key, &()),
        _ => {}
    }
    map.serialize_entry(key, field)
}

macro_rules! view {
    ($name:ident<$lt:lifetime> { $($id:ident: $ty:ty => $key:literal,)+ }) => {
        struct $name<$lt> { $($id: $ty,)+ }

        impl<$lt> Serialize for $name<$lt> {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                let mut map = serializer.serialize_map(None)?;
                $(member(&mut map, $key, &self.$id)?;)+
                map.end()
            }
        }

        impl<$lt> Field for $name<$lt> {
            #[cfg(test)]
            fn schema() -> Value {
                let mut required = Vec::new();
                $(if !<$ty as Field>::OPTIONAL { required.push($key); })+
                json!({"type":"object","required":required,"additionalProperties":false,
                    "properties":{ $($key: <$ty as Field>::schema(),)+ }})
            }
        }
    };
}

view!(Endpoint<'a> {
    host: &'a str => "host",
    port: u16 => "port",
    url: &'a str => "url",
});
view!(Process<'a> {
    id: &'a str => "id",
    pid: u64 => "pid",
    workspace_id: Option<&'a str> => "workspaceId",
    display_name: &'a str => "displayName",
    command: &'a str => "command",
    args: &'a str => "args",
    ports: &'a [u16] => "ports",
    addresses: Vec<Endpoint<'a>> => "addresses",
});
view!(Launch<'a> {
    id: &'a str => "id",
    name: &'a JsString => "name",
    port: u16 => "port",
    url: &'a str => "url",
    source: Source => "source",
    running: bool => "running",
});
view!(Listing<'a> {
    ok: bool => "ok",
    generated_at: &'a str => "generatedAt",
    servers: Vec<Process<'a>> => "servers",
    error: Option<&'a str> => "error",
    launch_servers: Option<Vec<Launch<'a>>> => "launchServers",
});

fn process(row: &ServerProcess) -> Process<'_> {
    let ServerProcess { id, pid, workspace_id, display_name, command, args, ports, addresses } = row;
    Process {
        id,
        pid: *pid,
        workspace_id: workspace_id.as_deref(),
        display_name,
        command,
        args,
        ports,
        addresses: addresses
            .iter()
            .map(|Address { host, port, url }| Endpoint { host, port: *port, url })
            .collect(),
    }
}

fn launch(row: &LaunchServer) -> Launch<'_> {
    let LaunchServer { declaration, running } = row;
    let super::LaunchServerDeclaration { id, name, port, url, source } = declaration;
    Launch { id, name, port: *port, url, source: Source(source), running: *running }
}

const INVENTORY_STATUS: u16 = 200;

pub(super) fn send(inventory: &Inventory, launches: Option<&[LaunchServer]>) -> crate::HttpReply {
    let Inventory { ok, generated_at, servers, error } = inventory;
    let body = Listing {
        ok: *ok,
        generated_at,
        servers: servers.iter().map(process).collect(),
        error: error.as_deref(),
        launch_servers: launches.map(|rows| rows.iter().map(launch).collect()),
    };
    let status = INVENTORY_STATUS;
    #[cfg(test)]
    let status = probe::status(status, Listing::schema());
    // Written as text: a window title may hold half of a UTF-16 pair, which a JSON value would lose.
    match serde_json::to_string(&body) {
        Ok(listing) => crate::HttpReply::raw_json(status, listing),
        Err(_) => crate::HttpReply::raw_json(500, r#"{"ok":false}"#.into()),
    }
}
