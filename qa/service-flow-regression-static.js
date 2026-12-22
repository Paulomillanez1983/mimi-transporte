const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

// Regresion del flujo de servicios (cliente y prestador) al modelo vigente:
// postpago 40% (el cliente paga al prestador al finalizar), PIN de inicio visible desde
// que el prestador acepta (con aviso de compartirlo al llegar) y panel prestador "MIMIGO Pro".
// Reemplaza los checks del modelo viejo (pago previo con Mercado Pago, "MIMI GO Pro").
const files = {
  packageJson: "package.json",
  mainClient: "mimi-servicios/src/main-client.js",
  renderClient: "mimi-servicios/src/ui/render-client.js",
  mainProvider: "mimi-servicios/src/main-provider.js",
  providerCss: "mimi-servicios/styles/provider.css",
  clientCss: "mimi-servicios/styles/client.css",
  rootManifest: "manifest-partners.json",
  providerManifest: "mimi-servicios/manifest-prestador.json",
  providerHtml: "mimi-servicios/prestador.html",
  publicProviderHtml: "prestador/index.html",
  getPin: "mimi-servicios/supabase/functions/svc-get-service-pin/index.ts",
  respondOffer: "mimi-servicios/supabase/functions/svc-provider-respond-offer/index.ts",
  startService: "mimi-servicios/supabase/functions/svc-start-service/index.ts"
};

const content = Object.fromEntries(Object.entries(files).map(([key, file]) => [key, read(file)]));

let failures = 0;
let passes = 0;

function check(name, condition, detail = "") {
  if (condition) {
    passes += 1;
    console.log(`PASS ${name}`);
    return;
  }
  failures += 1;
  console.error(`FAIL ${name}${detail ? ` - ${detail}` : ""}`);
}

check("package exposes service flow regression QA", /qa:service-flow-regression/.test(content.packageJson));

check("PIN is generated when provider accepts", /pin_generated:\s*true/.test(content.respondOffer) && /p_pin_ciphertext/.test(content.respondOffer));
check("PIN can only be fetched by the owning client", /request\.client_user_id !== user\.id/.test(content.getPin) && /request_forbidden/.test(content.getPin));
check("provider start validates submitted PIN", /submittedHash !== request\.service_pin_hash/.test(content.startService) && /service_pin_verified_at/.test(content.startService));
check("client fetches PIN during live hydration", /pinVisibleStatuses[\s\S]{0,240}await getServicePin\(activeRequest\.id\)/.test(content.mainClient));
check(
  "PIN se habilita apenas el prestador acepta (ACCEPTED a PROVIDER_ARRIVED)",
  /pinVisibleStatuses = \["ACCEPTED", "SCHEDULED", "PROVIDER_EN_ROUTE", "PROVIDER_ARRIVED"\]/.test(content.mainClient)
);
check("la tarjeta del PIN avisa compartirlo solo cuando el prestador llega", /Compartilo únicamente cuando el prestador llegue a tu domicilio/.test(content.renderClient));
check("client never renders PIN hash or ciphertext", !/service_pin_hash|service_pin_ciphertext/.test(content.renderClient));

check("client does not auto-open Mercado Pago after creating the request", !/openMercadoPagoCheckout\(/.test(content.mainClient));
check(
  "checkout queda solo detras del boton opcional Reintentar pago",
  /action === "create" \|\| action === "retry"[\s\S]{0,220}createPaymentForActiveRequest\(\{ openCheckout: true \}\)/.test(content.mainClient) &&
    /data-payment-action="create">Reintentar pago/.test(content.renderClient)
);
check("postpaid note visible in the service summary", /class="muted payment-note"/.test(content.renderClient) && /El pago se hace directo al prestador al finalizar el servicio/.test(content.renderClient));
check("payment note CSS is present in client styles", /\.payment-note/.test(content.clientCss));

check("provider panel install copy talks about the provider app", /Instalá la app de prestadores/.test(content.mainProvider));
check("provider HTML install copy talks about the provider app", /Instalá la app de prestadores/.test(content.providerHtml));
check("provider panel and public route load the partners manifest", /manifest-partners\.json/.test(content.providerHtml) && /manifest-partners\.json/.test(content.publicProviderHtml));
check(
  "provider manifest is MIMIGO Pro on /prestador",
  /"id":\s*"\/prestador\?app=mimigo-partner"/.test(content.providerManifest) &&
    /"name":\s*"MIMIGO Pro"/.test(content.providerManifest) &&
    /"id":\s*"\/prestador\?app=mimigo-partner"/.test(content.rootManifest)
);
check("install banner only shows when the PWA is not installed", /localStorage\.getItem\(PARTNER_PWA_INSTALLED_KEY\) !== "true"/.test(content.mainProvider));
check(
  "install dismissal is not persisted (banner can show again next visit)",
  /PARTNER_INSTALL_DISMISSED_KEY/.test(content.mainProvider) && /localStorage\.removeItem\(PARTNER_INSTALL_DISMISSED_KEY\)/.test(content.mainProvider)
);
check(
  "installed PWA marker only clears when the browser leaves standalone mode",
  /removeItem\(PARTNER_PWA_INSTALLED_KEY\)[\s\S]{0,220}isRunningAsInstalledPwa/.test(content.mainProvider)
);

check("provider Wallet remains a dedicated tab", /data-tab="wallet"[\s\S]*Wallet/.test(content.providerHtml) && /id="tabWallet"/.test(content.providerHtml));
check(
  "public provider route redirects to the provider panel",
  /mimi-servicios\/prestador\.html/.test(content.publicProviderHtml) && /window\.location\.replace\(/.test(content.publicProviderHtml)
);
check(
  "offer card stays inside the safe area on mobile",
  /\.offer-card-float:not\(\[hidden\]\)\s*\{[\s\S]{0,140}top:\s*calc\(env\(safe-area-inset-top/.test(content.providerCss)
);
check(
  "active service card leaves the map visible",
  /\.active-service-float:not\(\[hidden\]\)\s*\{[\s\S]{0,240}bottom:\s*142px !important/.test(content.providerCss)
);
check("collapsed sheet height stays bounded to the bottom nav", /--provider-bottom-nav-visible:\s*calc\(184px/.test(content.providerCss));

check("service flow regression does not touch Transporte", !/notificar-chofer|admin-list-drivers|dispatch-viaje|driver-|TRANSPORT_TRIP/.test([
  content.mainClient,
  content.renderClient,
  content.mainProvider,
  content.providerCss,
  content.clientCss
].join("\n")));
check("service flow regression does not enable production payments", !/PAYMENTS_REAL_ENABLED\s*=\s*true|PAYMENT_ENVIRONMENT\s*=\s*production/.test(Object.values(content).join("\n")));

if (failures) {
  console.error(`\n${failures} service flow regression checks failed.`);
  process.exit(1);
}

console.log(`\n${passes} service flow regression checks passed.`);
