//
//  TermsSheet.swift
//  Budj.It
//

import SwiftUI

/// Asks for agreement before a bank is linked. Closing it agrees to nothing.
struct TermsSheet: View {
    let onAccepted: () -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var terms: TermsDocument?
    @State private var hasAgreed = false
    @State private var isBusy = false
    @State private var error: APIError?

    var body: some View {
        NavigationStack {
            Page {
                if let error { ErrorNote(error: error) { await load() } }
                if let terms {
                    TermsText(terms: terms)
                    Toggle(terms.consent, isOn: $hasAgreed).tint(Theme.accent)
                    Button(isBusy ? "Saving…" : "Accept and continue") { Task { await accept(terms) } }
                        .buttonStyle(PrimaryButtonStyle())
                        .disabled(!hasAgreed || isBusy)
                } else if error == nil {
                    PageSkeleton()
                }
            }
            .navigationTitle("Terms and conditions")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
        .task { await load() }
    }

    private func load() async {
        do {
            terms = try await TermsDocument.load()
            error = nil
        } catch let failure as APIError {
            error = failure
        } catch {}
    }

    private func accept(_ shown: TermsDocument) async {
        isBusy = true
        defer { isBusy = false }
        do {
            try await model.acceptTerms(shown)
            onAccepted()
        } catch let failure as APIError {
            error = failure
            // The text changed while this was open: show the new one, unticked.
            if failure.code == "terms_changed" {
                hasAgreed = false
                await load()
            }
        } catch {}
    }
}

/// The document itself.
struct TermsText: View {
    let terms: TermsDocument

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 4) {
                Text(terms.title).font(.title2.bold()).foregroundStyle(Theme.textPrimary)
                Text("\(terms.operator) · Effective \(Format.day(terms.version, .long)), \(terms.version.prefix(4))").font(.caption).foregroundStyle(Theme.textSecondary)
            }
            Text(terms.intro)
            ForEach(terms.sections, id: \.title) { section in
                VStack(alignment: .leading, spacing: 8) {
                    Text(section.title).fontWeight(.semibold).foregroundStyle(Theme.textPrimary).accessibilityAddTraits(.isHeader)
                    ForEach(section.paragraphs ?? [], id: \.self) { Text($0) }
                    ForEach(section.bullets ?? [], id: \.self) { bullet in
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text("•").accessibilityHidden(true)
                            Text(bullet)
                        }
                    }
                }
            }
            ForEach(terms.links, id: \.url) { Link($0.label, destination: $0.url).linkStyle() }
        }
    }
}
