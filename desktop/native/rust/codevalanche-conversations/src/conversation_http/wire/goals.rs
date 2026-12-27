//! The ledger owns each goal. Only borrow its projection for the HTTP receipt.
use super::*;

// Keep the ledger's spelling, order and extension fields. The same field
// declarations choose the serializer and supply Studio's nested types.
trait Column<'a>: Field + Sized {
    fn borrow(value: &'a Value) -> Option<Self>;
}
impl<'a> Column<'a> for &'a str {
    fn borrow(value: &'a Value) -> Option<Self> { value.as_str() }
}
impl Column<'_> for bool {
    fn borrow(value: &Value) -> Option<Self> { value.as_bool() }
}
field!(u64, json!({"type":"integer","minimum":0}));
impl Column<'_> for u64 {
    fn borrow(value: &Value) -> Option<Self> { value.as_u64() }
}
impl<'a, T: Column<'a>> Column<'a> for Option<T> where Option<T>: Field {
    fn borrow(value: &'a Value) -> Option<Self> {
        if value.is_null() { Some(None) } else { T::borrow(value).map(Some) }
    }
}
impl<T: Field> Field for Vec<T> {
    fn schema() -> Value { json!({"type":"array","items":T::schema()}) }
}
impl<'a, T: Column<'a>> Column<'a> for Vec<T> {
    fn borrow(value: &'a Value) -> Option<Self> {
        value.as_array()?.iter().map(T::borrow).collect()
    }
}

macro_rules! row {
    ($name:ident<$lt:lifetime> { $($key:literal: $ty:ty,)+ } $(optional { $($opt:literal: $extra:ty,)+ })?) => {
        pub(super) struct $name<$lt>(&$lt serde_json::Map<String, Value>);
        impl<$lt> Column<$lt> for $name<$lt> {
            fn borrow(value: &$lt Value) -> Option<Self> { value.as_object().map(Self) }
        }
        impl<$lt> Field for $name<$lt> {
            fn schema() -> Value {
                json!({"type":"object","additionalProperties":true,"required":[$($key),+],
                    "properties":{ $($key: <$ty>::schema(),)+ $($($opt: <$extra>::schema(),)+)? }})
            }
        }
        impl<$lt> Serialize for $name<$lt> {
            fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
                let mut out = serializer.serialize_map(Some(self.0.len()))?;
                for (key, value) in self.0 {
                    match key.as_str() {
                        // A legacy ledger can contain one malformed value. Forward that
                        // value unchanged so Studio can mark this row unreadable while
                        // retaining valid neighbors and detecting duplicate identities.
                        $($key => match <$ty as Column>::borrow(value) {
                            Some(field) => out.serialize_entry($key, &field)?,
                            None => out.serialize_entry($key, value)?,
                        },)+
                        $($($opt => match <$extra as Column>::borrow(value) {
                            Some(field) => out.serialize_entry($opt, &field)?,
                            None => out.serialize_entry($opt, value)?,
                        },)+)?
                        _ => out.serialize_entry(key, value)?,
                    }
                }
                out.end()
            }
        }
    };
}

row!(CompletionRule<'a> {
    "status": &'a str, "requiresObjectiveAchieved": bool,
    "requiresNoRequiredWorkRemaining": bool, "requiresEvidenceAudit": bool,
});
row!(BlockedRule<'a> {
    "status": &'a str, "consecutiveBlockedTurnsRequired": u64,
    "requiresSameBlockingCondition": bool, "requiresNoMeaningfulProgressAvailable": bool,
});
row!(Receipt<'a> {
    "intentId": &'a str, "expectedControlRevision": u64, "resultControlRevision": u64,
    "controlState": &'a str, "reason": Option<&'a str>, "runId": Option<&'a str>,
} optional { "actorId": &'a str, });
row!(Attestation<'a> {
    "kind": &'a str, "actorId": &'a str, "sourceUpdatedAt": &'a str, "reviewedAt": &'a str,
    "objectiveSnapshot": &'a str, "objectiveAchieved": bool, "noRequiredWorkRemaining": bool,
    "evidenceReviewed": bool, "evidenceRefs": Vec<&'a str>, "summary": &'a str,
});
row!(Issue<'a> {
    "code": &'a str, "path": Vec<&'a str>,
} optional {
    "message": &'a str, "expected": &'a str, "origin": &'a str, "format": &'a str,
    "minimum": u64, "maximum": u64, "inclusive": bool, "pattern": &'a str,
    "options": Vec<&'a str>, "discriminator": &'a str, "note": &'a str,
});
row!(Goal<'a> {
    "id": &'a str, "objective": &'a str, "status": &'a str,
    "workspaceId": &'a str, "conversationId": &'a str,
} optional {
    "controlState": &'a str, "controlRevision": u64, "controlReceipts": Vec<Receipt<'a>>,
    "createdAt": &'a str, "updatedAt": &'a str, "actorId": &'a str,
    "completedAt": Option<&'a str>, "blockedAt": Option<&'a str>, "blockedReason": Option<&'a str>,
    "pausedAt": Option<&'a str>, "stoppedAt": Option<&'a str>, "workspaceRootRef": Option<&'a str>,
    "runId": &'a str, "relatedRunIds": Vec<&'a str>, "completionRule": CompletionRule<'a>,
    "completionAttestation": Option<Attestation<'a>>, "blockedRule": BlockedRule<'a>,
    "evidenceRefs": Vec<&'a str>, "latestProgressSummary": Option<&'a str>,
    "consecutiveBlockedTurnCount": u64, "blockingCondition": Option<&'a str>,
});
impl Field for Option<Goal<'_>> {
    fn schema() -> Value { json!({"anyOf":[Goal::schema(),{"type":"null"}]}) }
}
impl Field for Option<Attestation<'_>> {
    fn schema() -> Value { json!({"anyOf":[Attestation::schema(),{"type":"null"}]}) }
}

fn projection(value: &Value) -> Result<GoalList<'_>> {
    let goals = Vec::<Goal>::borrow(&value["goals"]).ok_or_else(crate::goals::invalid_document)?;
    let active = match value.get("activeGoal") {
        Some(Value::Null) => None,
        Some(Value::Object(goal)) => Some(Goal(goal)),
        _ => return Err(crate::goals::invalid_document()),
    };
    Ok(GoalList { goals, active })
}

pub(in crate::conversation_http) fn list(value: &Value) -> Result<Response> {
    read_goals(projection(value)?)
}

pub(in crate::conversation_http) fn read_failure(status: u16, error: &str) -> Result<Response> {
    let body = GoalReadFailure { error, goals: Vec::new(), active: () };
    match status {
        404 => goals_not_found(body),
        409 => goals_unavailable(body),
        _ => goals_failed(body),
    }
}

pub(in crate::conversation_http) fn write(value: &Value, set: bool) -> Result<Response> {
    let list = projection(value)?;
    if !set {
        return write_goals(list);
    }
    let goal = Goal::borrow(&value["goal"]).ok_or_else(crate::goals::invalid_document)?;
    set_goal(GoalSet { goals: list.goals, active: list.active, goal })
}

pub(in crate::conversation_http) fn invalid(error: &str, issues: &[Value]) -> Result<Response> {
    let issues = issues.iter().map(Issue::borrow).collect::<Option<Vec<_>>>().ok_or_else(crate::goals::invalid_document)?;
    goal_invalid(GoalIssues { error, issues })
}

pub(in crate::conversation_http) fn refused(status: u16, error: &str) -> Result<Response> {
    let body = GoalRefusal { error };
    match status {
        400 => goal_rejected(body),
        404 => goal_not_found(body),
        409 => goal_conflict(body),
        _ => goal_failed(body),
    }
}
