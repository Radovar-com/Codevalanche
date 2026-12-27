//! A typed HTTP declaration is checked in release builds. The JSON projection
//! stays lazy and is only evaluated when the native contract is exported.
use serde_json::Value;

pub(in crate::http) struct Message {
    pub(in crate::http) method: &'static str,
    pub(in crate::http) path: &'static str,
    pub(in crate::http) action: &'static str,
    pub(in crate::http) export: fn() -> Value,
}

// Match nonempty sections. The generators and native export tests verify
// their contents and units against the actual parsers and wire format.
macro_rules! declare {
    // All replies have either an explicit object or a typed projection.
    (@response { $($entry:tt)+ }) => { () };
    (@response ($factory:ident())) => {{
        let _: fn() -> serde_json::Value = $factory;
    }};
    (@part "errors": [$($entry:tt)+]) => { 1u8 };
    (@part "limits": {$($entry:tt)+}) => { 2u8 };
    (@part "deadlines": {$($entry:tt)+}) => { 4u8 };
    (@part "values": {$($entry:tt)+}) => { 0u8 };
    (@part "unchanged": $value:tt) => { 0u8 };
    (@part "request": {$($entry:tt)+}) => { 0u8 };
    (@part "controlCharacters": {$($entry:tt)+}) => { 0u8 };
    (@part "detailErrors": {$($entry:tt)+}) => { 0u8 };
    (@part "response": ($factory:ident())) => {{ let _: fn() -> serde_json::Value = $factory; 0u8 }};
    (@part "response": {$($entry:tt)+}) => { 0u8 };
    (@part "query": [$($entry:tt)+]) => { 0u8 };
    (@part "channels": [$($entry:tt)+]) => { 0u8 };
    (@part "summary": $entry:tt) => { 0u8 };
    (@part "stateAction": $entry:tt) => { 0u8 };
    (@part "fields": {$($entry:tt)+}) => { 0u8 };
    // These local schemas are deliberately absent from the revision-2 window
    // fingerprint. Policy still needs a nonempty reply and matching input.
    ({
        "method": $method:tt, "path": $path:tt, "action": $action:tt,
        "policy": {
            "request": { $($request:tt)+ }, "response": $response:tt,
            $($parts:tt)+
        }
    }) => {
        $crate::http::runs::message_contract::declare!(@wire $method, $path, $action, {}, {
            "request": { $($request)+ }, "response": $response, $($parts)+
        })
    };
    ({
        "method": $method:tt, "path": $path:tt, "action": $action:tt,
        $("nativeSchema": $schema:tt,)?
        "request": { $($request:tt)+ },
        $("studio": $studio:tt,)?
        "policy": { "response": $response:tt, $($parts:tt)+ }
    }) => {
        $crate::http::runs::message_contract::declare!(@wire $method, $path, $action, {
            $("nativeSchema": $schema,)? "request": { $($request)+ } $(, "studio": $studio)?
        }, { "response": $response, $($parts)+ })
    };
    ({
        "method": "GET", "path": $path:tt, "action": $action:tt,
        "nativeSchema": $schema:tt, "querySchema": { $($query:tt)+ },
        "browser": $browser:tt,
        "policy": { "response": { $($response:tt)+ }, $($parts:tt)+ }
    }) => {
        $crate::http::runs::message_contract::declare!(@wire "GET", $path, $action, {
            "nativeSchema": $schema, "querySchema": { $($query)+ }, "browser": $browser
        }, { "response": { $($response)+ }, $($parts)+ })
    };
    ({
        "method": "GET", "path": $path:tt, "action": $action:tt,
        "querySchema": { $($query:tt)+ }, "response": $response:tt,
        "policy": $policy:tt
    }) => {{
        const _: () = $crate::http::runs::message_contract::declare!(@response $response);
        $crate::http::runs::message_contract::declare!(@wire "GET", $path, $action, {
            "querySchema": { $($query)+ }, "response": $response
        }, $policy)
    }};
    (@wire $method:tt, $path:tt, $action:tt, {$($body:tt)*}, {$($name:tt : $section:tt),+}) => {{
        const PARTS: u8 = 0u8 $(| $crate::http::runs::message_contract::declare!(@part $name : $section))+;
        const _: () = assert!(PARTS == 7, "Missing message error, limit or deadline policy");
        $crate::http::runs::message_contract::Message {
            method: $method, path: $path, action: $action,
            export: || -> Value { json!({
                "method": $method, "path": $path, "action": $action,
                "policy": { $($name : $section),+ },
                $($body)*
            }) },
        }
    }};
    // An ordinary read is not a POST with an accidentally omitted body.
    ({
        "method": $method:tt, "path": $path:tt, "action": $action:tt,
        "response": $response:tt,
        $("browser": $browser:tt,)?
        "policy": $policy:tt
    }) => {{
        const _: () = $crate::http::runs::message_contract::declare!(@response $response);
        const _: () = assert!(matches!($method.as_bytes(), [b'G', b'E', b'T']), "A read must use GET");
        $crate::http::runs::message_contract::declare!(@wire $method, $path, $action, {
            "response": $response $(, "browser": $browser)?
        }, $policy)
    }};
    // Passive observation has a query. Driving execution requires a request.
    ({
        "method": "GET", "path": $path:tt, "action": $action:tt,
        "querySchema": { $($query:tt)+ },
        "sse": { $($events:tt)+ },
        "policy": $policy:tt
    }) => {
        $crate::http::runs::message_contract::declare!(@wire "GET", $path, $action, {
            "querySchema": { $($query)+ }, "sse": { $($events)+ }
        }, $policy)
    };
    ({
        "method": "POST", "path": $path:tt, "action": $action:tt,
        "nativeSchema": $schema:tt,
        "request": { $($request:tt)+ },
        "studio": $studio:tt,
        "sse": { $($events:tt)+ },
        "policy": $policy:tt
    }) => {
        $crate::http::runs::message_contract::declare!(@wire "POST", $path, $action, {
            "nativeSchema": $schema, "request": { $($request)+ },
            "studio": $studio, "sse": { $($events)+ }
        }, $policy)
    };
    ({
        "method": $method:tt, "path": $path:tt, "action": $action:tt,
        $("nativeSchema": $schema:tt,)?
        "request": { $($request:tt)+ },
        $("studio": $studio:tt,)?
        "response": $response:tt,
        $("sse": $sse:tt,)?
        $("browser": $browser:tt,)?
        "policy": $policy:tt
    }) => {{
        const _: () = $crate::http::runs::message_contract::declare!(@response $response);
        $crate::http::runs::message_contract::declare!(@wire $method, $path, $action, {
            $("nativeSchema": $schema,)?
            "request": { $($request)+ },
            $("studio": $studio,)?
            "response": $response
            $(, "sse": $sse)?
            $(, "browser": $browser)?
        }, $policy)
    }};
}

pub(in crate::http) use declare;
