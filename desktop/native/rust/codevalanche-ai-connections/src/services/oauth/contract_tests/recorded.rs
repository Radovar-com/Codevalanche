//! What five hosted services published about themselves on 23 Sep 2026, read by the real discovery:
//! the choice of which ones Studio offers rests on these answers.
use super::*;

struct Recorded(Value);

impl HttpTransport for Recorded {
    fn execute(&self, req: HttpRequest) -> Result<HttpResponse, TransportError> {
        let answer = &self.0[format!("{} {}", req.method, req.url)];
        let headers = answer["challenge"].as_str().map(|c| ("www-authenticate".to_owned(), c.to_owned()));
        Ok(HttpResponse {
            status: answer["status"].as_u64().unwrap_or(404) as u16,
            headers: headers.into_iter().collect(),
            body: answer.get("json").map(|body| serde_json::to_vec(body).unwrap()).unwrap_or_default(),
        })
    }
}

fn discovered(resource_url: &str) -> Result<Discovery, String> {
    let folder = tempfile::tempdir().unwrap();
    let mut c = context(folder.path(), Vec::new());
    c.transport = Arc::new(Recorded(serde_json::from_str(include_str!("recorded.json")).unwrap()));
    let service = ConnectorDefinition {
        id: "demo".into(), name: "Demo".into(), resource_url: resource_url.into(),
        icon_id: "demo".into(), source_label: "recorded".into(),
    };
    discover(&c, &service, &Cancellation::new())
}

#[test]
fn lovable_takes_a_public_client() {
    let lovable = discovered("https://mcp.lovable.dev").unwrap();
    assert_eq!(lovable.resource, "https://mcp.lovable.dev");
    assert_eq!(lovable.server["issuer"], "https://lovable.dev/oauth");
    assert_eq!(lovable.server["registration_endpoint"], "https://lovable.dev/oauth/register");
    assert_eq!(lovable.server["revocation_endpoint"], "https://lovable.dev/oauth/revoke");
    assert!(string_list(&lovable.server["token_endpoint_auth_methods_supported"]).contains(&"none".into()));
    assert_eq!(lovable.scopes, ["offline", "projects:read", "projects:write", "workspaces:read", "workspaces:write"]);
}

#[test]
fn github_and_google_offer_no_registration() {
    for resource in ["https://api.githubcopilot.com/mcp/", "https://drivemcp.googleapis.com/mcp/v1"] {
        assert_eq!(discovered(resource).err().as_deref(), Some("not_supported"), "{resource}");
    }
}

/// They publish all the protocol needs; Studio hides them because they admit only approved clients.
#[test]
fn figma_and_vercel_advertise_a_registration() {
    let figma = discovered("https://mcp.figma.com/mcp").unwrap();
    assert_eq!(figma.server["registration_endpoint"], "https://api.figma.com/v1/oauth/mcp/register");
    let vercel = discovered("https://mcp.vercel.com").unwrap();
    assert_eq!(vercel.resource, "https://mcp.vercel.com/");
    assert!(vercel.scopes.contains(&"offline_access".into()));
}
