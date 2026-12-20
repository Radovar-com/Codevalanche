use codevalanche_host_api::request::WireConversationSearchMessage;
use codevalanche_host_api::response::WireConversationSearchHit;
use codevalanche_host_api::{required_capability, HostRequest, HostResponse, KernelCapability};

#[test]
fn conversation_search_request_round_trips_and_requires_index_read() {
    let request = HostRequest::IndexConversationSearch {
        messages: vec![WireConversationSearchMessage {
            id: "message-1".to_owned(),
            conversation_id: "conversation-1".to_owned(),
            role: "assistant".to_owned(),
            created_at: "2026-01-01T00:00:00.000Z".to_owned(),
            title: "Prompt".to_owned(),
            body: "Știință in the body".to_owned(),
        }],
        query: "stiinta".to_owned(),
        offset: 3,
        limit: 7,
    };

    assert_eq!(required_capability(&request), KernelCapability::IndexRead);
    let json = serde_json::to_value(&request).expect("serialize request");
    assert_eq!(json["type"], "indexConversationSearch");
    assert_eq!(json["messages"][0]["conversationId"], "conversation-1");
    assert_eq!(serde_json::from_value::<HostRequest>(json).expect("round trip"), request);
}

#[test]
fn conversation_search_response_round_trips_with_utf16_coordinates_and_page_metadata() {
    let response = HostResponse::ConversationSearch {
        results: vec![WireConversationSearchHit {
            conversation_id: "conversation-1".to_owned(),
            message_id: "message-1".to_owned(),
            role: "assistant".to_owned(),
            created_at: "2026-01-01T00:00:00.000Z".to_owned(),
            snippet: "😀 Știință".to_owned(),
            snippet_match_start: 3,
            snippet_match_length: 7,
        }],
        next_offset: Some(10),
        total_matches: 13,
    };

    let json = serde_json::to_value(&response).expect("serialize response");
    assert_eq!(json["result"], "conversationSearch");
    assert_eq!(json["nextOffset"], 10);
    assert_eq!(json["totalMatches"], 13);
    assert_eq!(serde_json::from_value::<HostResponse>(json).expect("round trip"), response);
}
