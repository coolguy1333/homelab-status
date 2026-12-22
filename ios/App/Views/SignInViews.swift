import SwiftUI

/// First start: the server's address and a pairing code.
struct ServerSetupView: View {
    @EnvironmentObject var model: AppModel
    @State private var code = DebugLaunch.code ?? ""
    @State private var name = AppModel.defaultDeviceName

    private var noAddress: Bool { model.serverText.trimmingCharacters(in: .whitespaces).isEmpty }
    private var plainHTTP: Bool { model.serverText.lowercased().hasPrefix("http://") }
    private var riskyHTTP: Bool { plainHTTP && !AppModel.looksLocal(model.serverText) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("status.example.com", text: $model.serverText)
                        .textContentType(.URL).keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                } header: { Text("Your server") } footer: {
                    Text(verbatim: riskyHTTP ? "Not encrypted, and this does not look like an address on your own network: anyone on the way can read what the app sends. Use https."
                         : plainHTTP ? "Not encrypted: fine on your own network, not over the internet."
                         : "The address of your Homelab Status site. On your own network an address like http://192.168.1.20:3000 works too.")
                }
                Section {
                    TextField("ABCD-EFGH", text: $code)
                        .textInputAutocapitalization(.characters).autocorrectionDisabled().font(.title3.monospaced())
                        .submitLabel(.go).onSubmit { Task { await model.pair(code: code, name: name) } }
                    LabeledContent("Name") { TextField("This device", text: $name).multilineTextAlignment(.trailing) }
                } header: { Text("Pairing code") }
                // The button stands on its own under the card: inside it, the pill crowded the card's round corners.
                Section {
                    WideButton(title: "Pair this \(UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone")", busy: model.busy) {
                        Task { await model.pair(code: code, name: name) }
                    }
                    .disabled(model.busy || noAddress || code.trimmingCharacters(in: .whitespaces).isEmpty)
                } footer: {
                    Text("On the website, open Settings and press \"Show a pairing code\" under Phone app. The code works once, for 10 minutes. No password is stored on this device. The name is what the dashboard lists it as.")
                }
                if let p = model.problem { Section { Label(p, systemImage: "exclamationmark.triangle").foregroundStyle(Color.badText) } }
                Section {
                    Button("Sign in with the admin password") { Task { await model.connect() } }.disabled(model.busy || noAddress)
                } footer: { Text("Only for servers that sign in with a password (AUTH_MODE=password). With Cloudflare Access, sign in on the website and pair with a code.") }
            }
            .navigationTitle("Homelab Status")
        }
    }
}

/// Server known, not signed in: the admin password, where the server uses one.
struct SignInView: View {
    @EnvironmentObject var model: AppModel
    @State private var password = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(spacing: 10) {
                        Image(systemName: "waveform.path.ecg.rectangle.fill").font(.system(size: 52)).foregroundStyle(Color.goodText)
                        Text(model.siteTitle).font(.title2.weight(.semibold))
                        Text(model.api?.base.host ?? "").font(.subheadline).foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity).padding(.vertical, 8)
                    .listRowBackground(Color.clear)
                }
                if model.signInKind == .password {
                    Section {
                        SecureField("Admin password", text: $password)
                            .textContentType(.password).submitLabel(.go)
                            .onSubmit { Task { await model.signIn(password: password) } }
                    }
                    Section {
                        WideButton(title: "Sign in", busy: model.busy) { Task { await model.signIn(password: password) } }
                            .disabled(model.busy || password.isEmpty)
                    } footer: { Text("This server signs in with its admin password.") }
                } else {
                    Section {
                        Button("Pair with a code") { Task { await model.forgetServer() } }
                    } footer: {
                        Text("This server does not sign in with a password. Sign in on its website the usual way, open Settings, press \"Show a pairing code\" under Phone app and enter the code here.")
                    }
                }
                if let p = model.problem { Section { Label(p, systemImage: "exclamationmark.triangle").foregroundStyle(Color.badText) } }
                Section { Button("Use another server", role: .destructive) { Task { await model.forgetServer() } } }
            }
            .navigationTitle("Sign in")
            .navigationBarTitleDisplayMode(.inline)
        }
    }
}

/// A full-width prominent button on a row of its own (no card behind it), as in the system's sign-in forms.
private struct WideButton: View {
    let title: String
    let busy: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack { Spacer(); if busy { ProgressView().padding(.trailing, 6) }; Text(title).fontWeight(.semibold); Spacer() }
        }
        .buttonStyle(.borderedProminent).controlSize(.large)
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color.clear)
    }
}
