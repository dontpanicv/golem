import Foundation

struct APIError: LocalizedError {
    let status: Int
    let message: String
    var errorDescription: String? { message }
}

/// The Golem JSON API. Sends the bearer token on every request and reports a 401 to `onUnauthorized`.
final class APIClient {
    var baseURL = ""
    var token: String?
    var onUnauthorized: () -> Void = {}
    var session = URLSession.shared

    /// The app's session from the Keychain, for the Share extension and the intents, which have no `Session`.
    static func signedIn() -> APIClient {
        let api = APIClient()
        api.baseURL = Keychain.serverURL
            ?? Bundle.main.object(forInfoDictionaryKey: "GolemServerURL") as? String ?? ""
        api.token = Keychain.token
        // iOS can give a share sheet no network for a moment, which failed at once as "offline"; wait for it.
        let configuration = URLSessionConfiguration.default
        configuration.waitsForConnectivity = true
        configuration.timeoutIntervalForResource = 120
        api.session = URLSession(configuration: configuration)
        return api
    }

    // MARK: Auth

    /// Opened in a web authentication session; `challenge` is the base64url SHA-256 of the sign-in's verifier.
    func googleSignInURL(challenge: String) throws -> URL {
        try makeRequest("GET", "/api/v1/sign-in/google?challenge=\(challenge)").url!
    }

    /// Swaps the one-time code of a sign-in, with its verifier, for the session token.
    func signInToken(code: String, verifier: String) async throws -> String {
        let pair = ["code": code, "verifier": verifier]
        let body: [String: String] = try await post("/api/v1/sign-in/google/token", pair)
        guard let token = body["token"] else { throw APIError(status: 0, message: "Sign-in failed") }
        return token
    }

    func signOut() async throws {
        _ = try await send("POST", "/api/auth/sign-out")
    }

    // MARK: Workspaces

    func me() async throws -> Profile { try await get("/api/v1/me") }

    /// Makes a JPEG, PNG, or WebP file the person's profile picture.
    func uploadPicture(_ file: URL) async throws {
        _ = try await sendForm("/api/v1/me/picture", [:], [file])
    }

    func removePicture() async throws {
        _ = try await send("DELETE", "/api/v1/me/picture")
    }

    /// A profile picture at the path that `User` or `Member` gives.
    func profilePicture(_ path: String) async throws -> Data {
        try await send("GET", path).data
    }
    func workspace(_ id: String) async throws -> WorkspaceDetail { try await get("/api/v1/workspaces/\(id)") }
    func renameWorkspace(_ id: String, name: String) async throws -> Workspace {
        try decode(try await send("PUT", "/api/v1/workspaces/\(id)", ["name": name]).data)
    }

    /// The workspace's chat that never ends; the first call makes it.
    func orchestrator(workspaceID: String) async throws -> ChatSummary {
        try await get("/api/v1/workspaces/\(workspaceID)/orchestrator")
    }

    func createTopic(workspaceID: String, name: String, isPrivate: Bool) async throws -> Topic {
        try await post("/api/v1/workspaces/\(workspaceID)/topics", ["name": name, "private": isPrivate])
    }

    func renameTopic(workspaceID: String, topicID: String, name: String) async throws -> Topic {
        let path = "/api/v1/workspaces/\(workspaceID)/topics/\(topicID)"
        return try decode(try await send("PUT", path, ["name": name]).data)
    }

    func mergeTopic(workspaceID: String, topicID: String, into: String) async throws {
        _ = try await send("POST", "/api/v1/workspaces/\(workspaceID)/topics/\(topicID)/merge", ["into": into])
    }

    func createChat(
        workspaceID: String, topicID: String, text: String, files: [URL], progress: UploadShare? = nil
    ) async throws -> ChatSummary {
        let fields = ["topicId": topicID, "text": text]
        let path = "/api/v1/workspaces/\(workspaceID)/chats"
        return try decode(try await sendForm(path, fields, files, progress: progress).data)
    }

    func setChatSettled(workspaceID: String, chatID: String, settled: Bool) async throws {
        _ = try await post(
            "/api/v1/workspaces/\(workspaceID)/chats/\(chatID)/settled", ["settled": settled]
        ) as ChatSummary
    }

    func moveChat(workspaceID: String, chatID: String, topicID: String) async throws {
        _ = try await post(
            "/api/v1/workspaces/\(workspaceID)/chats/\(chatID)/topic", ["topicId": topicID]
        ) as ChatSummary
    }

    func search(workspaceID: String, query: String) async throws -> SearchResponse {
        // `&`, `+`, and `=` are allowed in a query but would end or change the `q` value.
        let allowed = CharacterSet.urlQueryAllowed.subtracting(CharacterSet(charactersIn: "&+="))
        let escaped = query.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
        return try await get("/api/v1/workspaces/\(workspaceID)/search?q=\(escaped)")
    }

    func recentSearches(workspaceID: String) async throws -> RecentSearches {
        try await get("/api/v1/workspaces/\(workspaceID)/searches")
    }

    func saveSearch(workspaceID: String, query: String) async throws -> RecentSearches {
        try await post("/api/v1/workspaces/\(workspaceID)/searches", ["query": query])
    }

    func members(workspaceID: String) async throws -> [Member] {
        try await get("/api/v1/workspaces/\(workspaceID)/members")
    }

    func addMember(workspaceID: String, email: String) async throws -> Member {
        try await post("/api/v1/workspaces/\(workspaceID)/members", ["email": email])
    }

    // MARK: Routines

    func routines(workspaceID: String, topicID: String) async throws -> TopicRoutines {
        try await get("/api/v1/workspaces/\(workspaceID)/topics/\(topicID)/routines")
    }

    func brief(workspaceID: String, topicID: String) async throws -> Brief? {
        let found: TopicBrief = try await get("/api/v1/workspaces/\(workspaceID)/topics/\(topicID)/brief")
        return found.brief
    }

    func setRoutine(_ id: String, enabled: Bool) async throws -> Routine {
        try decode(try await send("PUT", "/api/v1/routines/\(id)", ["enabled": enabled]).data)
    }

    func runRoutine(_ id: String) async throws {
        _ = try await send("POST", "/api/v1/routines/\(id)/runs")
    }

    func deleteRoutine(_ id: String) async throws {
        _ = try await send("DELETE", "/api/v1/routines/\(id)")
    }

    // MARK: Chats

    /// `voice`: spoken in a conversation, so the answer is written to be read aloud.
    func sendMessage(
        chatID: String, text: String, files: [URL], voice: Bool = false, progress: UploadShare? = nil
    ) async throws {
        let fields = voice ? ["text": text, "voice": "true"] : ["text": text]
        _ = try await sendForm("/api/v1/chats/\(chatID)/messages", fields, files, progress: progress)
    }

    // MARK: Files

    /// The files of a topic, or the person's own for a nil `topicID`.
    func files(workspaceID: String, topicID: String?) async throws -> [SavedFile] {
        (try await get(filesPath(workspaceID, topicID)) as SavedFiles).files
    }

    func uploadFiles(workspaceID: String, topicID: String?, files: [URL]) async throws -> [SavedFile] {
        (try decode(try await sendForm(filesPath(workspaceID, topicID), [:], files).data) as SavedFiles).files
    }

    /// Returns the files left where the file was.
    func deleteFile(workspaceID: String, fileID: String) async throws -> [SavedFile] {
        let data = try await send("DELETE", "/api/v1/workspaces/\(workspaceID)/files/\(fileID)").data
        return (try decode(data) as SavedFiles).files
    }

    /// Downloads a file of the workspace to a temporary folder under its own name, for Quick Look.
    func download(workspaceID: String, file: FileRef) async throws -> URL {
        let request = try makeRequest("GET", "/api/v1/workspaces/\(workspaceID)/files/\(file.id)")
        let (location, response) = try await session.download(for: request)
        try check(response, data: Data())
        let folder = FileManager.default.temporaryDirectory.appending(path: file.id)
        try? FileManager.default.removeItem(at: folder)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let url = folder.appending(path: file.name.isEmpty ? response.suggestedFilename ?? file.id : file.name)
        try FileManager.default.moveItem(at: location, to: url)
        return url
    }

    /// A JPEG of a picture file at most 1024 pixels long, for its thumbnail in a message.
    func picture(workspaceID: String, fileID: String) async throws -> Data {
        try await send("GET", "/api/v1/workspaces/\(workspaceID)/files/\(fileID)/picture").data
    }

    /// Reads the server-sent events of a chat until the stream ends, the task is cancelled, or an error occurs.
    func chatEvents(_ id: String, onState: (ChatState) -> Void) async throws {
        try await events("/api/v1/chats/\(id)/events", named: "chat", onEvent: onState)
    }

    /// Answers an approval; `scope` "turn" also allows the rest of the turn's changes on that machine.
    func answerApproval(chatID: String, approvalID: String, allow: Bool, scope: String = "once") async throws {
        _ = try await send(
            "POST", "/api/v1/chats/\(chatID)/approvals/\(approvalID)", ["allow": allow, "scope": scope]
        )
    }

    /// Stops the agent of a chat: it drops the messages it has not read yet and ends its run.
    func stopChat(_ id: String) async throws {
        _ = try await send("POST", "/api/v1/chats/\(id)/stop")
    }

    /// Reads the chats of a workspace whose agent works, at once and after every change, until the stream ends, the
    /// task is cancelled, or an error occurs.
    func workingEvents(workspaceID: String, onChats: ([String]) -> Void) async throws {
        try await events("/api/v1/workspaces/\(workspaceID)/working", named: "working") { (event: WorkingChats) in
            onChats(event.chatIds)
        }
    }

    private func events<Event: Decodable>(
        _ path: String, named name: String, onEvent: (Event) -> Void
    ) async throws {
        var request = try makeRequest("GET", path)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.timeoutInterval = 24 * 60 * 60
        let (bytes, response) = try await session.bytes(for: request)
        try check(response, data: Data())
        var event = ""
        // `lines` drops empty lines, so each `data:` line is one event; the server sends its JSON on one line.
        for try await line in bytes.lines {
            if line.hasPrefix("event:") {
                event = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
            } else if line.hasPrefix("data:"), event == name {
                onEvent(try decode(Data(line.dropFirst(5).utf8)))
            }
        }
    }

    // MARK: LLM provider

    func llm() async throws -> Llm { try await get("/api/v1/llm") }
    func llmLogin() async throws -> Llm { try await post("/api/v1/llm/login") }
    func llmLogout() async throws -> Llm { try await post("/api/v1/llm/logout") }
    func setModel(_ model: String) async throws -> Llm {
        try decode(try await send("PUT", "/api/v1/llm/model", ["model": model]).data)
    }
    func setEffort(_ effort: String) async throws -> Llm {
        try decode(try await send("PUT", "/api/v1/llm/effort", ["effort": effort]).data)
    }

    /// Restarts Golem, which then reads its configuration again.
    func restartServer() async throws {
        _ = try await send("POST", "/api/v1/server/restart")
    }

    // MARK: Transport

    private func filesPath(_ workspaceID: String, _ topicID: String?) -> String {
        "/api/v1/workspaces/\(workspaceID)\(topicID.map { "/topics/\($0)" } ?? "")/files"
    }

    func get<Response: Decodable>(_ path: String) async throws -> Response {
        try decode(try await send("GET", path).data)
    }

    func post<Response: Decodable>(_ path: String, _ body: [String: Any]? = nil) async throws -> Response {
        try decode(try await send("POST", path, body).data)
    }

    func send(
        _ method: String, _ path: String, _ body: [String: Any]? = nil
    ) async throws -> (data: Data, response: HTTPURLResponse) {
        var request = try makeRequest(method, path)
        if let body {
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await session.data(for: request)
        return (data, try check(response, data: data))
    }

    /// A `multipart/form-data` post: the text fields, then one `files` part per file.
    /// Sends a form with files; `progress` gets the share of the body sent so far, from 0 to 1.
    private func sendForm(
        _ path: String, _ fields: [String: String], _ files: [URL], progress: UploadShare? = nil
    ) async throws -> (data: Data, response: HTTPURLResponse) {
        var request = try makeRequest("POST", path)
        let boundary = "golem-\(UUID().uuidString)"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        var body = Data()
        func part(_ headers: String, _ content: Data) {
            body.append(Data("--\(boundary)\r\n\(headers)\r\n\r\n".utf8))
            body.append(content)
            body.append(Data("\r\n".utf8))
        }
        for (name, value) in fields {
            part("Content-Disposition: form-data; name=\"\(name)\"", Data(value.utf8))
        }
        for file in files {
            // A quote would end the name; browsers send it as %22 too.
            let name = file.lastPathComponent.replacingOccurrences(of: "\"", with: "%22")
            let disposition = "Content-Disposition: form-data; name=\"files\"; filename=\"\(name)\""
            part("\(disposition)\r\nContent-Type: application/octet-stream", try Data(contentsOf: file))
        }
        body.append(Data("--\(boundary)--\r\n".utf8))
        let (data, response) = try await session.upload(
            for: request, from: body, delegate: progress.map(UploadProgress.init)
        )
        return (data, try check(response, data: data))
    }

    private func makeRequest(_ method: String, _ path: String) throws -> URLRequest {
        let base = baseURL.trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        // Only TLS proves that the server is Golem before the token goes to it; a simulator talks to its own Mac.
        guard let url = URL(string: base + path), url.scheme == "https" || url.host == "localhost" else {
            throw APIError(status: 0, message: "The server address is not valid.")
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        return request
    }

    @discardableResult
    private func check(_ response: URLResponse, data: Data) throws -> HTTPURLResponse {
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        if 200..<300 ~= http.statusCode { return http }
        if http.statusCode == 401, token != nil { onUnauthorized() }
        // `/api/v1` errors use `error`; better-auth errors under `/api/auth` use `message`.
        let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let message = body?["error"] as? String ?? body?["message"] as? String
        let fallback = HTTPURLResponse.localizedString(forStatusCode: http.statusCode).capitalized
        throw APIError(status: http.statusCode, message: message ?? fallback)
    }

    func decode<Response: Decodable>(_ data: Data) throws -> Response {
        try JSONDecoder().decode(Response.self, from: data)
    }
}

extension APIClient {
    /// The newest messages of a chat, or the ones before one of its messages.
    func chat(_ id: String, before messageID: String? = nil) async throws -> ChatState {
        try await get("/api/v1/chats/\(id)" + (messageID.map { "?before=\($0)" } ?? ""))
    }
}

/// The inbox, and the devices and Live Activities that get pushes.
extension APIClient {
    func inbox(workspaceID: String) async throws -> Inbox {
        try await get("/api/v1/workspaces/\(workspaceID)/notifications")
    }

    /// Marks one notification read, or all of the workspace's for a nil `id`.
    func readNotifications(workspaceID: String, id: String?) async throws -> Inbox {
        try await post("/api/v1/workspaces/\(workspaceID)/notifications/read", id.map { ["id": $0] } ?? [:])
    }

    func addDevice(token: String, environment: String) async throws {
        _ = try await send("POST", "/api/v1/devices", ["token": token, "environment": environment])
    }

    func removeDevice(token: String) async throws {
        _ = try await send("DELETE", "/api/v1/devices/\(token)")
    }

    /// Gives Golem the push token of a Live Activity, in hex, that follows the work for the person's newest message.
    func followActivity(chatID: String, token: String, environment: String) async throws {
        _ = try await send(
            "POST", "/api/v1/chats/\(chatID)/live-activity", ["token": token, "environment": environment]
        )
    }
}

/// The facts that the family writes by hand; every agent of the workspace reads them.
extension APIClient {
    func facts(workspaceID: String) async throws -> Facts {
        try await get("/api/v1/workspaces/\(workspaceID)/facts")
    }

    func setFacts(workspaceID: String, text: String) async throws -> Facts {
        try decode(try await send("PUT", "/api/v1/workspaces/\(workspaceID)/facts", ["text": text]).data)
    }
}

/// The calls of agents' phone tools (`PhoneLink`).
extension APIClient {
    /// Reads the calls for the person's phone until the stream ends, the task is cancelled, or an error occurs.
    /// `Call` is `PhoneCall`, which only the app has, not the Share extension.
    func phoneCalls<Call: Decodable>(onCall: (Call) -> Void) async throws {
        try await events("/api/v1/phone/calls", named: "call", onEvent: onCall)
    }

    /// Answers a call with text and JPEG pictures.
    func answerPhoneCall(_ id: String, text: String, images: [Data]) async throws {
        let path = "/api/v1/phone/calls/\(id)"
        guard !images.isEmpty else {
            _ = try await send("POST", path, ["text": text])
            return
        }
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let files = try images.enumerated().map { index, image in
            let file = folder.appending(path: "\(index + 1).jpg")
            try image.write(to: file)
            return file
        }
        _ = try await sendForm(path, ["text": text], files)
    }

    /// Answers a call with the error that its tool fails with.
    func answerPhoneCall(_ id: String, error: String) async throws {
        _ = try await send("POST", "/api/v1/phone/calls/\(id)", ["error": error])
    }
}

/// Gets the share of an upload's body sent so far, from 0 to 1.
typealias UploadShare = @Sendable (Double) -> Void

/// Tells how much of an upload's body was sent, as the share from 0 to 1.
nonisolated private final class UploadProgress: NSObject, URLSessionTaskDelegate, Sendable {
    let report: @Sendable (Double) -> Void

    init(_ report: @escaping @Sendable (Double) -> Void) {
        self.report = report
    }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
        totalBytesSent: Int64, totalBytesExpectedToSend: Int64
    ) {
        guard totalBytesExpectedToSend > 0 else { return }
        report(Double(totalBytesSent) / Double(totalBytesExpectedToSend))
    }
}
