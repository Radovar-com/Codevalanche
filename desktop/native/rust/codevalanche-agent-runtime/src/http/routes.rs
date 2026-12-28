pub use codevalanche_projects::http::{listed_path, RouteDefinition};
use std::collections::BTreeMap;
include!("bindings.rs");
pub struct RouteMatch<'a> {
    pub definition: &'static RouteDefinition,
    pub params: BTreeMap<&'static str, &'a str>,
}
pub fn route_for(path: &str) -> Option<RouteMatch<'_>> {
    let segments: Vec<_> = path.split('/').collect();
    ROUTES.iter().find_map(|definition| {
        let pattern: Vec<_> = definition.path.split('/').collect();
        if pattern.len() != segments.len() {
            return None;
        }
        let mut params = BTreeMap::new();
        for (expected, actual) in pattern.into_iter().zip(&segments) {
            if let Some(key) = expected
                .strip_prefix('[')
                .and_then(|value| value.strip_suffix(']'))
            {
                if actual.is_empty() {
                    return None;
                }
                params.insert(key, *actual);
            } else if expected != *actual {
                return None;
            }
        }
        Some(RouteMatch { definition, params })
    })
}
