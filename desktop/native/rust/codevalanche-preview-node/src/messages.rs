use super::{NodeDiscoveryResult, NodeStatus};

// Follow the UI's requested bundle -> English lookup, with explicit fallback
// metadata. Callers pass an already resolved locale; this code reads no OS setting.
pub(super) fn apply(result: &mut NodeDiscoveryResult, locale: &str) {
    let romanian = locale == "ro";
    result.resolved_locale = if romanian { "ro" } else { "en" }.into();
    result.uses_fallback = locale != result.resolved_locale;
    let version = result.version.as_deref().unwrap_or("");
    let requirement = &result.requirement;
    let (key, message) = match (result.status, romanian) {
        (NodeStatus::Ready, false) => ("ready", format!("Node.js {version} is available for preview.")),
        (NodeStatus::Ready, true) => ("ready", format!("Node.js {version} este disponibil pentru previzualizare.")),
        (NodeStatus::Missing, false) => ("missing", format!("Node.js was not found in the supplied paths. Install Node.js {requirement}, then retry preview.")),
        (NodeStatus::Missing, true) => ("missing", format!("Node.js nu a fost găsit în căile furnizate. Instalează Node.js {requirement}, apoi reîncearcă previzualizarea.")),
        (NodeStatus::Incompatible, false) => ("incompatible", format!("Node.js {version} does not meet the preview requirement {requirement}. Install a compatible Node.js version, then retry preview.")),
        (NodeStatus::Incompatible, true) => ("incompatible", format!("Node.js {version} nu îndeplinește cerința {requirement} pentru previzualizare. Instalează o versiune Node.js compatibilă, apoi reîncearcă previzualizarea.")),
        (NodeStatus::Unreadable, false) => ("unreadable", "The supplied Node.js executable could not be verified. Check the installation, then retry preview.".into()),
        (NodeStatus::Unreadable, true) => ("unreadable", "Executabilul Node.js furnizat nu a putut fi verificat. Verifică instalarea, apoi reîncearcă previzualizarea.".into()),
        (NodeStatus::Cancelled, false) => ("cancelled", "Node.js detection was cancelled.".into()),
        (NodeStatus::Cancelled, true) => ("cancelled", "Detectarea Node.js a fost anulată.".into()),
    };
    result.message_key = format!("studio.preview.node.{key}");
    result.message = message;
}
