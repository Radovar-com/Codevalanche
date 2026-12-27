//! Canonical route ownership and path-specific request limits.
use percent_encoding::percent_decode_str;
use std::collections::BTreeMap;
pub const CHAT_UPLOAD_BYTES: usize = 14 * 1024 * 1024;
pub const PRODUCED_UPLOAD_BYTES: usize = 22 * 1024 * 1024;
pub const OTHER_JSON_BYTES: usize = 1024 * 1024;
pub(crate) const TRANSFER_JSON_BYTES: usize = 8 * 1024 * 1024;
/// `chat-attachments/generated` POST: Node's `length > 5_000_000` bound.
pub const GENERATED_UPLOAD_BYTES: usize = 5_000_000;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RouteId {
    ArchiveDelete,
    ArchiveSweep,
    ArchiveWorkspaces,
    ImportAutosync,
    ImportChatgptExport,
    ImportConversation,
    ImportSync,
    ImportRun,
    ImportSources,
    ImportStatus,
    VoiceActivity,
    VoiceDialogue,
    VoiceEngine,
    VoiceSynthesis,
    VoiceTranscribe,
    ChatAttachments,
    GeneratedAttachments,
    ProducedAttachments,
    Conversation,
    Conversations,
    ConversationById,
    ConversationExport,
    ConversationImport,
    ConversationImportPreview,
    ActivityContext,
    Fork,
    Goals,
    Handoff,
    Messages,
    Reactions,
    Report,
    Search,
}
#[derive(Debug)]
pub struct Definition {
    pub id: RouteId,
    pub path: &'static str,
    pub methods: &'static [&'static str],
}
/// The one address a route is declared with. A route without a declaration does not compile.
pub(crate) const fn path_of(id: RouteId) -> &'static str {
    let mut at = 0;
    while DEFINITIONS[at].id as usize != id as usize {
        at += 1;
    }
    DEFINITIONS[at].path
}
pub const DEFINITIONS:&[Definition]=&[
Definition{id:RouteId::ArchiveDelete,path:"/api/codevalanche-desktop/archive/conversations/delete",methods:&["DELETE"]},
Definition{id:RouteId::ArchiveSweep,path:"/api/codevalanche-desktop/archive/sweep-plan",methods:&["GET"]},
Definition{id:RouteId::ArchiveWorkspaces,path:"/api/codevalanche-desktop/archive/workspaces",methods:&["DELETE", "GET"]},
Definition{id:RouteId::ImportAutosync,path:"/api/codevalanche-desktop/import/autosync",methods:&["POST"]},
Definition{id:RouteId::ImportChatgptExport,path:"/api/codevalanche-desktop/import/chatgpt-export",methods:&["POST"]},
Definition{id:RouteId::ImportConversation,path:"/api/codevalanche-desktop/import/conversation",methods:&["GET"]},
Definition{id:RouteId::ImportSync,path:"/api/codevalanche-desktop/import/conversation/sync",methods:&["POST"]},
Definition{id:RouteId::ImportRun,path:"/api/codevalanche-desktop/import/run",methods:&["POST"]},
Definition{id:RouteId::ImportSources,path:"/api/codevalanche-desktop/import/sources",methods:&["GET"]},
Definition{id:RouteId::ImportStatus,path:"/api/codevalanche-desktop/import/status",methods:&["GET"]},
Definition{id:RouteId::VoiceActivity,path:"/api/codevalanche-desktop/voice/activity",methods:&["POST"]},
Definition{id:RouteId::VoiceDialogue,path:"/api/codevalanche-desktop/voice/dialogue",methods:&["POST"]},
Definition{id:RouteId::VoiceEngine,path:"/api/codevalanche-desktop/voice/engine",methods:&["GET", "POST"]},
Definition{id:RouteId::VoiceSynthesis,path:"/api/codevalanche-desktop/voice/synthesis",methods:&["GET", "POST"]},
Definition{id:RouteId::VoiceTranscribe,path:"/api/codevalanche-desktop/voice/transcribe",methods:&["GET", "POST"]},
Definition{id:RouteId::ChatAttachments,path:"/api/codevalanche/workspaces/[workspaceId]/chat-attachments",methods:&["GET", "POST"]},
Definition{id:RouteId::GeneratedAttachments,path:"/api/codevalanche/workspaces/[workspaceId]/chat-attachments/generated",methods:&["GET", "POST"]},
Definition{id:RouteId::ProducedAttachments,path:"/api/codevalanche/workspaces/[workspaceId]/chat-attachments/produced",methods:&["GET"]},
Definition{id:RouteId::Conversation,path:"/api/codevalanche/workspaces/[workspaceId]/conversation",methods:&["GET"]},
Definition{id:RouteId::Conversations,path:"/api/codevalanche/workspaces/[workspaceId]/conversations",methods:&["GET", "POST"]},
Definition{id:RouteId::ConversationById,path:"/api/codevalanche/workspaces/[workspaceId]/conversations/[conversationId]",methods:&["DELETE", "PATCH"]},
Definition{id:RouteId::ConversationExport,path:"/api/codevalanche/workspaces/[workspaceId]/conversations/[conversationId]/export",methods:&["GET"]},
Definition{id:RouteId::ConversationImport,path:"/api/codevalanche/workspaces/[workspaceId]/conversations/transfer/import",methods:&["POST"]},
Definition{id:RouteId::ConversationImportPreview,path:"/api/codevalanche/workspaces/[workspaceId]/conversations/transfer/preview",methods:&["POST"]},
Definition{id:RouteId::ActivityContext,path:"/api/codevalanche/workspaces/[workspaceId]/conversations/[conversationId]/activity-context",methods:&["GET", "PATCH"]},
Definition{id:RouteId::Fork,path:"/api/codevalanche/workspaces/[workspaceId]/conversations/[conversationId]/fork",methods:&["POST"]},
Definition{id:RouteId::Goals,path:"/api/codevalanche/workspaces/[workspaceId]/conversations/[conversationId]/goals",methods:&["GET", "POST"]},
Definition{id:RouteId::Handoff,path:"/api/codevalanche/workspaces/[workspaceId]/conversations/[conversationId]/handoff",methods:&["GET"]},
Definition{id:RouteId::Messages,path:"/api/codevalanche/workspaces/[workspaceId]/conversations/[conversationId]/messages",methods:&["DELETE", "POST"]},
Definition{id:RouteId::Reactions,path:"/api/codevalanche/workspaces/[workspaceId]/conversations/[conversationId]/reactions",methods:&["GET", "PATCH"]},
Definition{id:RouteId::Report,path:"/api/codevalanche/workspaces/[workspaceId]/conversations/[conversationId]/report",methods:&["GET"]},
Definition{id:RouteId::Search,path:"/api/codevalanche/workspaces/[workspaceId]/conversations/search",methods:&["GET"]},
];
#[derive(Debug)]
pub struct MatchedRoute {
    pub definition: &'static Definition,
    pub workspace_id: Option<String>,
    pub conversation_id: Option<String>,
    pub legacy_prefix: Option<&'static str>,
}
impl MatchedRoute {
    pub fn allowed_methods(&self) -> Vec<&'static str> {
        let mut methods = self.definition.methods.to_vec();
        if methods.contains(&"GET") {
            methods.push("HEAD");
        }
        methods.push("OPTIONS");
        methods.sort_unstable();
        methods.dedup();
        methods
    }
    pub fn body_limit(&self, method: &str) -> usize {
        if matches!(method, "GET" | "HEAD" | "OPTIONS") {
            return 0;
        }
        match self.definition.id {
            RouteId::ConversationImport | RouteId::ConversationImportPreview => TRANSFER_JSON_BYTES,
            RouteId::ChatAttachments => CHAT_UPLOAD_BYTES,
            // The handler answers Node's own 413 above 5 000 000 bytes; this cap
            // only lets such a body reach it (the shell reads at most this much).
            RouteId::ProducedAttachments | RouteId::GeneratedAttachments => PRODUCED_UPLOAD_BYTES,
            _ => OTHER_JSON_BYTES,
        }
    }
    pub fn allows(&self, method: &str) -> bool {
        method == "OPTIONS"
            || self.definition.methods.contains(&method)
            || (method == "HEAD" && self.definition.methods.contains(&"GET"))
    }
}
pub fn resolve(path: &str) -> Option<MatchedRoute> {
    let (canonical, legacy) = if let Some(rest) = path.strip_prefix("/api/creator-desktop/") {
        (
            format!("/api/codevalanche-desktop/{rest}"),
            Some("/api/creator-desktop"),
        )
    } else if let Some(rest) = path.strip_prefix("/api/creator/") {
        (format!("/api/codevalanche/{rest}"), Some("/api/creator"))
    } else {
        (path.to_string(), None)
    };
    if canonical.contains('?') || canonical.contains('#') {
        return None;
    }
    let actual: Vec<_> = canonical.split('/').collect();
    let mut ordered: Vec<_> = DEFINITIONS.iter().collect();
    ordered.sort_by_key(|definition| definition.path.matches('[').count());
    for definition in ordered {
        let expected: Vec<_> = definition.path.split('/').collect();
        if expected.len() != actual.len() {
            continue;
        }
        let mut workspace_id = None;
        let mut conversation_id = None;
        let mut matched = true;
        for (want, got) in expected.iter().zip(&actual) {
            if *want == "[workspaceId]" || *want == "[conversationId]" {
                if got.is_empty() {
                    matched = false;
                    break;
                }
                let value = percent_decode_str(got).decode_utf8().ok()?.into_owned();
                if *want == "[workspaceId]" {
                    workspace_id = Some(value)
                } else {
                    conversation_id = Some(value)
                }
            } else if want != got {
                matched = false;
                break;
            }
        }
        if matched {
            return Some(MatchedRoute {
                definition,
                workspace_id,
                conversation_id,
                legacy_prefix: legacy,
            });
        }
    }
    None
}
pub fn query(raw: Option<&str>) -> BTreeMap<String, String> {
    let mut values = BTreeMap::new();
    for (key, value) in url::form_urlencoded::parse(raw.unwrap_or("").as_bytes()) {
        values
            .entry(key.into_owned())
            .or_insert_with(|| value.into_owned());
    }
    values
}
