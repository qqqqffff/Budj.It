//
//  CardForm.swift
//  Budj.It
//
//  PayPal's hosted card fields. Number, expiry date and security code are typed into
//  frames that PayPal serves, so neither the app nor Apollo SFS ever holds them.
//

import SwiftUI
import WebKit

/// The card form that is open, and who waits for it.
struct CardRequest: Identifiable {
    let orderId: String
    let clientId: String
    let currency: String
    let price: String
    let isTest: Bool

    var id: String { orderId }
}

struct CardForm: View {
    let request: CardRequest
    /// True once PayPal has attached the card to the order.
    let finish: (Bool) -> Void

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if request.isTest { TestPaymentNotice().padding([.horizontal, .top], 16) }
                CardFieldsView(request: request) { finish(true) }
            }
            .background(Theme.page)
            .navigationTitle("Pay by card")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { finish(false) } } }
        }
        .preferredColorScheme(.light)
    }
}

private struct CardFieldsView: UIViewRepresentable {
    let request: CardRequest
    let approved: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(approved: approved) }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.userContentController.add(context.coordinator, name: "checkout")
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.isOpaque = false
        view.backgroundColor = .clear
        // Apollo's address, as PayPal's fields only work on a website's page.
        view.loadHTMLString(CardPage.html(for: request), baseURL: ApolloSession.baseURL)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}

    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        view.configuration.userContentController.removeScriptMessageHandler(forName: "checkout")
    }

    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        private let approved: () -> Void
        private var isLoaded = false

        init(approved: @escaping () -> Void) { self.approved = approved }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            // Frames on the page belong to PayPal and the card's bank.
            guard message.frameInfo.isMainFrame, message.body as? String == "approved" else { return }
            approved()
        }

        /// The page itself never goes anywhere else.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard action.targetFrame?.isMainFrame != false else { return .allow }
            defer { isLoaded = true }
            return isLoaded ? .cancel : .allow
        }
    }
}

enum CardPage {
    /// A value as JavaScript, safe inside a script element.
    private static func script(_ value: String) -> String {
        let json = (try? JSONEncoder().encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? "\"\""
        return json.replacing("<", with: "\\u003c")
    }

    static func html(for request: CardRequest) -> String {
        var sdk = URLComponents(string: "https://www.paypal.com/sdk/js")!
        sdk.queryItems = [
            .init(name: "client-id", value: request.clientId), .init(name: "currency", value: request.currency),
            .init(name: "intent", value: "capture"), .init(name: "components", value: "card-fields"),
        ]
        return page
            .replacing("$SDK", with: script(sdk.url?.absoluteString ?? ""))
            .replacing("$ORDER", with: script(request.orderId))
            .replacing("$LABEL", with: script(request.isTest ? "Pay \(request.price) (test)" : "Pay \(request.price)"))
    }

    /// Sized and colored like the app's own forms. 16 px keeps iOS from zooming in.
    private static let page = """
    <!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
      * { box-sizing: border-box }
      body { font: 16px -apple-system, sans-serif; color: #374151; background: #f9fafb; margin: 0 auto; padding: 16px; max-width: 480px }
      h2 { font-size: 15px; margin: 20px 0 10px; color: #111827 }
      label { display: block; font-size: 15px; font-weight: 500; margin: 0 0 6px }
      .hosted { margin: 0 -6px 10px }
      .row { display: flex; gap: 12px } .row > * { flex: 1; min-width: 0 }
      input { width: 100%; height: 44px; font: inherit; color: #111827; background: #fff; border: 1px solid #d1d5db; border-radius: 10px; padding: 0 12px; margin: 0 0 14px }
      input:focus { outline: 2px solid #2563eb; outline-offset: -1px }
      button { width: 100%; height: 44px; font: inherit; font-weight: 500; color: #fff; background: #2563eb; border: 0; border-radius: 10px; margin-top: 8px }
      button:disabled { opacity: .5 }
      #problem { color: #b91c1c; background: #fef2f2; border: 1px solid #fecaca; border-radius: 10px; padding: 12px 16px; margin: 0 0 14px; font-size: 15px }
      .note { font-size: 13px; color: #6b7280 }
    </style></head><body>
    <div id="problem" role="alert" hidden></div>
    <p id="loading" role="status">Loading PayPal’s card form…</p>
    <form id="form" hidden novalidate>
      <h2>Card</h2>
      <div class="hosted" id="number"></div>
      <div class="row"><div class="hosted" id="expiry"></div><div class="hosted" id="cvv"></div></div>
      <div class="hosted" id="name"></div>
      <h2>Billing address</h2>
      <label for="line1">Street address</label><input id="line1" autocomplete="address-line1">
      <label for="city">City</label><input id="city" autocomplete="address-level2">
      <div class="row">
        <div><label for="state">State</label><input id="state" autocomplete="address-level1" maxlength="2" autocapitalize="characters"></div>
        <div><label for="zip">ZIP code</label><input id="zip" autocomplete="postal-code" inputmode="numeric"></div>
      </div>
      <button id="pay"></button>
      <p class="note">PayPal processes the card. Budj.It and Apollo SFS never see its number.</p>
    </form>
    <script>
      const el = (id) => document.getElementById(id);
      const say = (text) => { el('problem').textContent = text; el('problem').hidden = !text; if (text) scrollTo(0, 0); };
      const unavailable = () => { el('loading').hidden = true; say('The card form could not be loaded. Close it and try again, or pay another way.'); };
      el('pay').textContent = $LABEL;
      const start = () => {
        if (!window.paypal || !paypal.CardFields) return unavailable();
        const fields = paypal.CardFields({
          createOrder: () => $ORDER,
          onApprove: () => window.webkit.messageHandlers.checkout.postMessage('approved'),
          onError: () => say('PayPal did not accept this card. Check the details or use another one.'),
          style: { input: { 'font-size': '16px', color: '#111827', height: '44px', padding: '0 12px', border: '1px solid #d1d5db', 'border-radius': '10px' }, '.invalid': { color: '#b91c1c' } },
        });
        if (!fields.isEligible()) return unavailable();
        Promise.all([
          fields.NumberField({ placeholder: 'Card number' }).render('#number'),
          fields.ExpiryField({ placeholder: 'MM/YY' }).render('#expiry'),
          fields.CVVField({ placeholder: 'Security code' }).render('#cvv'),
          fields.NameField({ placeholder: 'Name on card' }).render('#name'),
        ]).then(() => { el('loading').hidden = true; }).catch(unavailable);
        el('form').hidden = false;
        el('form').addEventListener('submit', async (event) => {
          event.preventDefault();
          say('');
          const text = (id) => el(id).value.trim();
          if (!['line1', 'city', 'state', 'zip'].every(text)) return say('Fill in the whole billing address.');
          el('pay').disabled = true;
          try {
            const state = await fields.getState();
            if (!state.isFormValid) return say('Check the card number, expiry date, security code and name.');
            await fields.submit({ billingAddress: {
              addressLine1: text('line1'), adminArea2: text('city'), adminArea1: text('state').toUpperCase(), postalCode: text('zip'), countryCode: 'US',
            } });
          } catch (error) {
            say('PayPal did not accept this card. Check the details or use another one.');
          } finally {
            el('pay').disabled = false;
          }
        });
      };
      const sdk = document.createElement('script');
      sdk.src = $SDK; sdk.onload = start; sdk.onerror = unavailable;
      document.head.append(sdk);
    </script></body></html>
    """
}

#if DEBUG
#Preview {
    // PayPal's public id for trying out its buttons and fields.
    CardForm(request: CardRequest(orderId: "preview", clientId: "test", currency: "USD", price: "$9.99", isTest: true)) { _ in }
}
#endif
