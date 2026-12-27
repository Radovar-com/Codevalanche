#[derive(Debug)]
pub struct RouteDefinition {
    pub path: &'static str,
    pub methods: &'static [(&'static str, &'static str)],
}

/// The one listed path with this ending. Refused at compile time when the table
/// has none or several, so a reply can't be declared for a route nobody serves.
pub const fn listed_path(routes: &[RouteDefinition], ending: &str) -> &'static str {
    let ending = ending.as_bytes();
    let mut found = "";
    let mut index = 0;
    while index < routes.len() {
        let path = routes[index].path.as_bytes();
        if path.len() >= ending.len() {
            let start = path.len() - ending.len();
            let mut at = 0;
            while at < ending.len() && path[start + at] == ending[at] {
                at += 1;
            }
            if at == ending.len() {
                assert!(found.is_empty(), "Several routes have this ending");
                found = routes[index].path;
            }
        }
        index += 1;
    }
    assert!(!found.is_empty(), "No route has this ending");
    found
}
