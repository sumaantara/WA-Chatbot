import chromium from "@sparticuz/chromium";
import puppeteer from "puppeteer-core";

/** Render the same finalized LOA preview used by the studio as an A4 PDF. */
export async function renderLoaPdf(html) {
  const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH || await chromium.executablePath();
  const browser = await puppeteer.launch({
    args: chromium.args,
    defaultViewport: chromium.defaultViewport,
    executablePath,
    headless: true,
  });

  try {
    const page = await browser.newPage();
    page.setDefaultNavigationTimeout(30_000);
    await page.setContent(html, { waitUntil: "load", timeout: 30_000 });
    await page.waitForFunction(() => {
      const preview = document.querySelector("#docLoa");
      return preview && preview.innerText.trim().length > 0;
    }, { timeout: 30_000 });
    await page.evaluate(() => document.fonts.ready);
    return await page.pdf({
      format: "A4",
      printBackground: true,
      preferCSSPageSize: true,
      margin: { top: "12mm", right: "14mm", bottom: "12mm", left: "14mm" },
    });
  } finally {
    await browser.close();
  }
}
