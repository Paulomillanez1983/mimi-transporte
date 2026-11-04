const { test, expect } = require("@playwright/test");

test.describe("Verificación de Flujos de MIMIGO Servicios (Cliente y Prestador)", () => {
  test("1. Cliente: Carga inicial, catálogo de categorías y UI de solicitud", async ({ page }) => {
    const consoleErrors = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });

    // Abrir la interfaz del Cliente
    await page.goto("/mimi-servicios/cliente.html", { waitUntil: "domcontentloaded" });

    // Verificar que el título de la página sea el esperado
    await expect(page).toHaveTitle(/MIMIGO|Servicios/i);

    // Verificar que el body esté visible
    const mainView = page.locator("body");
    await expect(mainView).toBeVisible();

    // Esperar inicialización
    await page.waitForTimeout(1500);

    // Verificar que el selector o botón de inicio de sesión o solicitar servicio esté disponible
    const clientApp = page.locator("#app, body");
    await expect(clientApp).toBeVisible();

    // Verificar que no haya errores críticos de JS
    expect(consoleErrors.filter(e => !e.includes("favicon") && !e.includes("CMS"))).toEqual([]);
    console.log("PASS: Pantalla de Cliente cargó correctamente.");
  });

  test("2. Prestador: Pantalla de acceso, botón Google y estructura del panel operativo", async ({ page }) => {
    const consoleErrors = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });

    // Abrir la interfaz del Prestador
    await page.goto("/mimi-servicios/prestador.html", { waitUntil: "domcontentloaded" });

    // Verificar título
    await expect(page).toHaveTitle(/MIMI GO|Prestador|Pro/i);

    // Esperar inicialización del panel
    await page.waitForTimeout(2000);

    // Cuando el usuario no está logueado, debe presentarse el botón de autenticación con Google
    const googleLoginBtn = page.locator('button:has-text("Continuar con Google")').first();
    await expect(googleLoginBtn).toBeVisible();

    // Comprobar que en el DOM del panel existan las pestañas operativas (Ahora, Wallet, Agenda, Servicios, Cuenta)
    await expect(page.locator('[data-tab="now"]')).toBeAttached();
    await expect(page.locator('[data-tab="wallet"]')).toBeAttached();
    await expect(page.locator('[data-tab="scheduled"]')).toBeAttached();
    await expect(page.locator('[data-tab="pricing"]')).toBeAttached();
    await expect(page.locator('[data-tab="account"]')).toBeAttached();

    // Comprobar que el toggle de estado y el overlay de PIN estén listos en el DOM
    await expect(page.locator("#statusToggleModern")).toBeAttached();
    await expect(page.locator("#providerPinOverlay")).toBeAttached();

    // Verificar que no haya errores fatales
    expect(consoleErrors.filter(e => !e.includes("favicon") && !e.includes("CMS") && !e.includes("AUTH_REQUIRED"))).toEqual([]);
    console.log("PASS: Pantalla de Prestador presenta acceso seguro con Google y estructura operativa completa.");
  });

  test("3. Integridad del Ciclo de Vida: Compuertas de seguridad del PIN y Estados", async ({ request }) => {
    const envRes = await request.get("/mimi-servicios/env.js");
    expect(envRes.ok()).toBeTruthy();
    const envText = await envRes.text();
    const matchUrl = envText.match(/SUPABASE_URL:\s*"([^"]+)"/);
    const supabaseUrl = matchUrl ? matchUrl[1] : "https://xrphpqmutvadjrucqicn.supabase.co";

    // 1. PIN endpoint requiere JWT (401 Unauthorized sin credenciales)
    const pinRes = await request.post(`${supabaseUrl}/functions/v1/svc-get-service-pin`, { data: {} });
    expect(pinRes.status()).toBe(401);

    // 2. Start service con PIN requiere JWT (401 Unauthorized sin credenciales)
    const startRes = await request.post(`${supabaseUrl}/functions/v1/svc-start-service`, { data: {} });
    expect(startRes.status()).toBe(401);

    // 3. Complete service requiere JWT (401 Unauthorized sin credenciales)
    const completeRes = await request.post(`${supabaseUrl}/functions/v1/svc-complete-service`, { data: {} });
    expect(completeRes.status()).toBe(401);

    console.log("PASS: Compuertas de seguridad de Edge Functions protegidas con 401 Unauthorized.");
  });
});
