import Testing

@testable import Golem

/// The server sends only the newest messages of a chat; the app keeps the earlier ones that it loaded.
@Suite("Chat state")
struct ChatStateTests {
    private func state(_ ids: [Int], earlier: Bool) -> ChatState {
        ChatState(
            chat: ChatSummary(id: "c", topicId: "t", title: "", updatedAt: 0, settledAt: nil),
            messages: ids.map {
                Message(
                    id: "\($0)", authorId: nil, author: "Golem", agent: true, text: "", time: Double($0),
                    failed: false, streaming: false, files: [], work: nil
                )
            },
            earlier: earlier, running: false, approvals: []
        )
    }

    @Test func earlierMessagesStay() {
        let next = state([4, 5, 6], earlier: true).following(state([1, 2, 3, 4, 5], earlier: false))
        #expect(next.messages.map(\.id) == ["1", "2", "3", "4", "5", "6"])
        #expect(!next.earlier)
    }

    @Test func aGapLeavesOnlyTheNewest() {
        let next = state([8, 9], earlier: true).following(state([1, 2], earlier: false))
        #expect(next.messages.map(\.id) == ["8", "9"])
        #expect(next.earlier)
    }
}
