const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

// Modelo vigente (18/12/2026): postpago con comision del 40% sobre la tarifa del prestador.
// El cliente NO paga por adelantado en la app: le paga al prestador al finalizar el servicio
// (efectivo o transferencia) el total = tarifa + 40%. Al completar el trabajo, MIMIGO registra
// la deuda de comision del prestador (platform_fee_snapshot) y lo bloquea si no paga.
// Los checks de "pago previo con Mercado Pago" del modelo anterior se reemplazaron por estos.
const files = {
  mainClient: "mimi-servicios/src/main-client.js",
  renderClient: "mimi-servicios/src/ui/render-client.js",
  paymentApi: "mimi-servicios/src/payments/payment-api.js",
  mainProvider: "mimi-servicios/src/main-provider.js",
  renderProvider: "mimi-servicios/src/ui/render-provider.js",
  serviceApi: "mimi-servicios/src/services/service-api.js",
  lifecycle: "mimi-servicios/supabase/functions/_shared/service-lifecycle.ts",
  pricing: "mimi-servicios/supabase/functions/_shared/services/pricing.ts",
  startService: "mimi-servicios/supabase/functions/svc-start-service/index.ts",
  getPaymentStatus: "mimi-servicios/supabase/functions/get-payment-status/index.ts",
  searchProviders: "mimi-servicios/supabase/functions/svc-search-providers/index.ts",
  respondOffer: "mimi-servicios/supabase/functions/svc-provider-respond-offer/index.ts",
  commissionPay: "mimi-servicios/supabase/functions/svc-commission-pay/index.ts",
  packageJson: "package.json"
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

function ordered(source, first, second) {
  const left = source.indexOf(first);
  const right = source.indexOf(second);
  return left >= 0 && right >= 0 && left < right;
}

const providerBundle = `${content.mainProvider}\n${content.renderProvider}`;

check("package exposes service payment lifecycle QA", /qa:services-payment-lifecycle/.test(content.packageJson));
check("client creates request before payment intent", ordered(content.mainClient, "step 5 OK: request created", "step 6: creating payment intent"));
check("client creates payment intent only for positive total", /const totalForPayment = Number/.test(content.mainClient) && /if \(totalForPayment > 0\)/.test(content.mainClient));
check("client skips immediate payment for quote or zero total", /step 6 SKIPPED/.test(content.mainClient) && /quote_required/.test(content.mainClient));
check(
  "client muestra copy postpago: paga al prestador al finalizar con 40% MIMIGO incluido",
  /El pago se hace directo al prestador al finalizar el servicio/.test(content.renderClient) &&
    /El total incluye el 40% de servicio MIMIGO/.test(content.renderClient) &&
    /Total a pagar al prestador/.test(content.renderClient)
);
check("client payment refresh uses get-payment-status", /getPaymentStatus\(payment\.id\)/.test(content.mainClient) && /sync_warning/.test(content.paymentApi));
check(
  "client puede cancelar mientras busca o espera respuesta del prestador",
  /canCancelRequest =[\s\S]{0,240}SEARCHING[\s\S]{0,140}PENDING_PROVIDER_RESPONSE/.test(content.renderClient) &&
    /function isClientRequestCancellable[\s\S]{0,220}COMPLETED[\s\S]{0,80}CANCELLED/.test(content.mainClient)
);
check(
  "client cancels pending checkout before cancelling the request",
  ordered(content.mainClient, "cancelPayment(payment.id, paymentReason)", "updateRequestStatus(appConfig.functions.cancelRequest")
);
check(
  "client shows cancellation policy before confirming when payment was approved",
  /isApprovedPaymentStatus\(paymentStatus\)/.test(content.mainClient) &&
    /requestCancellationConfirmation\(/.test(content.mainClient) &&
    /cancellation_fee/.test(content.mainClient)
);
check(
  "payment panel cancel routes through the same request cancellation",
  /data-payment-action="cancel">Cancelar solicitud/.test(content.renderClient) &&
    /action === "cancel"[\s\S]{0,180}cancelActiveClientRequest\(/.test(content.mainClient)
);
check("client does not call provider acceptance directly", !/provider-respond-offer|svc-provider-respond-offer/.test(content.mainClient));

check("provider offer card exposes provider price only", /Tu precio/.test(content.renderProvider) && !/Cliente paga|CLIENTE PAGA/.test(providerBundle));
check("provider offer card exposes payment state", /providerPaymentStatusLabel/.test(content.renderProvider) && /Pago pendiente/.test(providerBundle) && /Pago confirmado/.test(providerBundle));
check(
  "provider accept sets EN_ROUTE or BOOKED_UPCOMING without payment gate",
  /actions\.setProviderStatus\(isImmediate \? "EN_ROUTE" : "BOOKED_UPCOMING"\)/.test(content.mainProvider)
);
check(
  "provider en-route no longer waits for payment approval",
  !/Esperamos el pago confirmado/.test(providerBundle) && !/after_accept_payment_check/.test(content.mainProvider)
);
check(
  "lifecycle payment guard is a postpaid no-op",
  /export async function assertRequestPaymentApproved[\s\S]{0,520}required: false, approved: true/.test(content.lifecycle)
);

check("shared lifecycle exports payment approval guard", /export async function assertRequestPaymentApproved/.test(content.lifecycle));
check("shared lifecycle blocks paid requests without approved payment", /context_type", "SERVICE_REQUEST"/.test(content.lifecycle) && /APPROVED/.test(content.lifecycle) && /payment_not_approved/.test(content.lifecycle));
check("shared lifecycle returns HTTP 402 for payment guard", /payment_not_approved"\) return 402/.test(content.lifecycle));
check("provider transition uses payment guard", ordered(content.lifecycle, "await assertRequestPaymentApproved(admin, request);", "const now = new Date().toISOString()"));
check("provider complete uses payment guard", /handleProviderComplete[\s\S]*await assertRequestPaymentApproved\(admin, request\)/.test(content.lifecycle));
check("start service validates payment before PIN", ordered(content.startService, "await assertRequestPaymentApproved(admin, request);", "service_pin_hash"));
check("start service returns HTTP 402 for unpaid service", /message === "payment_not_approved" \? 402/.test(content.startService));

// Postpago 40%: comision como deuda del prestador al completar.
check("fee centralizado en 40% en pricing.ts", /MIMI_PLATFORM_FEE_PERCENT = 40/.test(content.pricing));
check("vista previa del cliente calcula 40%", /platform_fee_percent: 40/.test(content.serviceApi) && /0\.4/.test(content.serviceApi));
check(
  "provider complete registra deuda de comision con platform_fee_snapshot",
  /platform_fee_snapshot/.test(content.lifecycle) && /svc_provider_add_commission_debt/.test(content.lifecycle)
);
check("busqueda excluye prestadores bloqueados por deuda", /commission_blocked/.test(content.searchProviders));
check("aceptar oferta rechaza prestador bloqueado por deuda", /commission_debt_blocked/.test(content.respondOffer));
check("svc-commission-pay cobra la deuda con Mercado Pago", /getPaymentProvider/.test(content.commissionPay));

check("get-payment-status can post accounting when webhook is missing", /postApprovedPaymentAccounting/.test(content.getPaymentStatus) && /payment_status_sync/.test(content.getPaymentStatus));
check("get-payment-status skips accounting for sandbox/test money", /if \(isTest \|\| !payment\.provider_id\) return/.test(content.getPaymentStatus));
check("get-payment-status recomputes provider wallet after approved real sync", /financial_recompute_provider_wallet_foundation/.test(content.getPaymentStatus));
check("get-payment-status does not mark approved without provider call", ordered(content.getPaymentStatus, "provider.getPaymentStatus", ".update(patch)") && !/status:\s*"APPROVED"/.test(content.getPaymentStatus));
check("service API dashboard fallback uses provider amount", /provider_price_snapshot/.test(content.serviceApi) && !/acc \+ Number\(item\.total_price_snapshot/.test(content.serviceApi));

check("payment lifecycle does not touch Transporte", !/notificar-chofer|admin-list-drivers|dispatch-viaje|driver-|TRANSPORT_TRIP/.test(`${content.lifecycle}\n${content.startService}\n${providerBundle}`));
check("payment lifecycle does not enable real payments", !/PAYMENTS_REAL_ENABLED\s*=\s*true|PAYMENT_ENVIRONMENT\s*=\s*production/.test(Object.values(content).join("\n")));

if (failures) {
  console.error(`\n${failures} service payment lifecycle checks failed.`);
  process.exit(1);
}

console.log(`\n${passes} service payment lifecycle checks passed.`);
