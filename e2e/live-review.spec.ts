import { expect, test, type Page } from "@playwright/test";
import { createDataset } from "../src/db/dataset";
import { Repository } from "../src/domain/repository";
import { wasm } from "../tests/helpers/sqlite";
import { openAssessmentMenu } from "./helpers/assessment";
import { mapFilters, openDatasetFile, showMap, simUrl } from "./helpers/usability";

async function openAssessment(page: Page, name: string) {
  await openAssessmentMenu(page);
  await page.getByRole("button", { name, exact: true }).press("Enter");
  return page.getByRole("dialog", { name, exact: true });
}

async function demo(page: Page, width = 1363, height = 936) {
  await page.setViewportSize({ width, height });
  await page.context().setOffline(true);
  await page.goto(simUrl);
  await page.getByRole("button", { name: "Explore fictional demo" }).click();
}

test("SIM-UX-01 dependency paths distinguish hidden, mixed and genuinely empty scope", async ({ page }) => {
  const db = await createDataset("Fictional dependency paths", wasm);
  try {
    const repo = new Repository(db);
    const network = repo.createNetwork({ name: "Branch", kind: "internal", marking: "UNCLASSIFIED" });
    const service = (name: string, foundational = false) =>
      repo.createService({ name, foundational, networkId: network.id, marking: "UNCLASSIFIED" });
    const hidden = service("Chat");
    const mixed = service("Portal");
    const identity = service("Identity", true);
    const dns = service("DNS", true);
    const legacyDns = service("Legacy DNS", true);
    const ordinary = service("Reports");
    service("Isolated");
    const restricted = service("Filtered consumer");
    const otherNetwork = repo.createNetwork({ name: "Other branch", kind: "internal", marking: "UNCLASSIFIED" });
    const remote = repo.createService({
      name: "Remote directory",
      foundational: true,
      networkId: otherNetwork.id,
      marking: "UNCLASSIFIED",
    });
    for (const consumer of [hidden, mixed])
      for (const provider of [identity, dns])
        repo.addDependency({ consumerServiceId: consumer.id, providerServiceId: provider.id });
    repo.addDependency({ consumerServiceId: mixed.id, providerServiceId: ordinary.id });
    repo.addDependency({ consumerServiceId: restricted.id, providerServiceId: remote.id });
    repo.addDependency({ consumerServiceId: hidden.id, providerServiceId: legacyDns.id });
    const scenario = repo.createScenario({ name: "Planning" });
    repo.addScenarioChange(scenario.id, { kind: "retire", serviceId: legacyDns.id });
    await openDatasetFile(page, db.export(), "path-review.sqlite");
  } finally {
    db.close();
  }
  await showMap(page);
  const view = page.getByLabel("View", { exact: true });
  await view.selectOption({ label: "Compare: Planning" });
  await mapFilters(page);
  await page.getByTestId("map-area").getByLabel("Network", { exact: true }).selectOption({ label: "Branch" });
  await page.keyboard.press("Escape");

  const dialog = await openAssessment(page, "Decision views");
  await dialog.getByRole("combobox", { name: "View", exact: true }).selectOption("paths");
  await dialog.getByRole("button", { name: "Chat (Branch)", exact: true }).click();
  await expect(dialog.getByText(/3 reachable services excluded/)).toBeVisible();
  await dialog.getByRole("combobox", { name: "Projection" }).selectOption({ label: "To-Be: Planning" });
  await dialog.getByRole("button", { name: "Chat (Branch)", exact: true }).click();
  await expect(dialog.getByText("No reachable services in the current scope.")).toBeVisible();
  await expect(dialog.getByText(/0 reachable services in scope/)).toBeVisible();
  await expect(dialog.getByText(/2 reachable services excluded/)).toBeVisible();
  const reveal = dialog.getByRole("button", { name: "Show foundational links" });
  await reveal.press("Enter");
  await expect(dialog.getByRole("combobox", { name: "Projection" })).toHaveValue("To-Be: Planning");
  await expect(dialog.getByRole("combobox", { name: "Direction" })).toHaveValue("upstream");
  await expect(dialog.locator(".decision-scope")).toContainText("Network: Branch");
  await expect(dialog.getByText(/2 reachable services in scope/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Identity (Branch)", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "DNS (Branch)", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Legacy DNS (Branch)", exact: true })).toBeHidden();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  await mapFilters(page);
  const foundational = page.getByRole("checkbox", { name: /^Show foundational links/ });
  await expect(foundational).not.toBeChecked();
  await page.keyboard.press("Escape");
  await openAssessment(page, "Decision views");
  await dialog.getByRole("combobox", { name: "View", exact: true }).selectOption("paths");
  await dialog.getByRole("button", { name: "Portal (Branch)", exact: true }).click();
  await expect(dialog.getByText(/1 reachable service in scope/)).toBeVisible();
  await expect(dialog.getByText(/2 reachable services excluded/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Reports (Branch)", exact: true })).toBeVisible();
  await dialog.getByRole("combobox", { name: "Direction" }).selectOption("downstream");
  await expect(dialog.getByText("No services recorded in this direction.")).toBeVisible();
  await expect(reveal).toBeHidden();
  await dialog.getByRole("button", { name: "Choose another service" }).click();
  await dialog.getByRole("button", { name: "Isolated (Branch)", exact: true }).click();
  await expect(dialog.getByText("No services recorded in this direction.")).toBeVisible();
  await dialog.getByRole("button", { name: "Choose another service" }).click();
  await dialog.getByRole("button", { name: "Filtered consumer (Branch)", exact: true }).click();
  await expect(dialog.getByText(/1 reachable service excluded/)).toBeVisible();
  await expect(reveal).toBeHidden();
});

test("SIM-UX-01 can reveal a shorter foundational route to a service already in scope", async ({ page }) => {
  const db = await createDataset("Fictional alternate paths", wasm);
  try {
    const repo = new Repository(db);
    const network = repo.createNetwork({ name: "Branch", kind: "internal", marking: "UNCLASSIFIED" });
    const service = (name: string, foundational = false) =>
      repo.createService({ name, foundational, networkId: network.id, marking: "UNCLASSIFIED" });
    const root = service("Root");
    const foundation = service("Foundation", true);
    const bridge = service("Bridge");
    const relay = service("Relay");
    const endpoint = service("Endpoint");
    for (const [consumer, provider] of [
      [foundation, root],
      [bridge, root],
      [relay, bridge],
      [endpoint, relay],
      [endpoint, foundation],
    ] as const) {
      repo.addDependency({ consumerServiceId: consumer.id, providerServiceId: provider.id });
    }
    await openDatasetFile(page, db.export(), "alternate-path.sqlite");
  } finally {
    db.close();
  }
  await showMap(page);
  const dialog = await openAssessment(page, "Decision views");
  await dialog.getByRole("combobox", { name: "View", exact: true }).selectOption("paths");
  await dialog.getByRole("button", { name: "Root (Branch)", exact: true }).click();
  await dialog.getByRole("combobox", { name: "Direction" }).selectOption("downstream");
  const expand = dialog.getByRole("button", { name: "Add one hop" });
  await expand.press("Enter");
  await expand.press("Enter");
  const row = dialog.locator(".decision-rows > li").filter({
    has: page.getByRole("button", { name: "Endpoint (Branch)", exact: true }),
  });
  const path = row.getByRole("list", { name: "Recorded path from consumer to provider" }).getByRole("listitem");
  await expect(path).toHaveText(["Endpoint (Branch)", "Relay (Branch)", "Bridge (Branch)", "Root (Branch)"]);
  await dialog.getByRole("button", { name: "Show foundational links" }).click({ timeout: 5000 });
  await expect(path).toHaveText(["Endpoint (Branch)", "Foundation (Branch)", "Root (Branch)"]);
  await expect(dialog.getByText(/4 reachable services in scope/)).toBeVisible();
});

test("SIM-UX-02 expanded comparison changes leave room to draw and fit the map", async ({ page }) => {
  await demo(page);
  await page.getByLabel("View", { exact: true }).selectOption({ label: "Compare: Shared planning hub" });
  const proposals = page.locator(".map-proposals");
  const canvas = page.getByTestId("map-canvas");
  const collapsedHeight = (await canvas.boundingBox())?.height ?? 0;
  await proposals.locator("summary").press("Enter");
  await expect(proposals.getByRole("listitem")).toHaveCount(3);
  await page.getByRole("button", { name: "Fit map", exact: true }).click();
  await expect.poll(async () => (await canvas.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(300);
  await expect.poll(async () => (await canvas.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(collapsedHeight - 24);
  await expect(page.getByRole("group", { name: "Map zoom" })).toBeInViewport();
  await proposals.getByRole("button", { name: /Merge Common Picture/ }).press("Enter");
  await expect(page.getByRole("region", { name: "Inspect related record" })).toContainText("Merge Common Picture");
});

test("SIM-UX-02 long comparison lists scroll within the map at narrow and short sizes", async ({ page }) => {
  const db = await createDataset("Fictional long proposal", wasm);
  try {
    const repo = new Repository(db);
    const network = repo.createNetwork({ name: "Branch", kind: "internal", marking: "UNCLASSIFIED" });
    repo.createService({ name: "Recorded service", networkId: network.id, marking: "UNCLASSIFIED" });
    const scenario = repo.createScenario({ name: "Expansion" });
    for (let index = 1; index <= 13; index++) {
      repo.addScenarioChange(scenario.id, {
        kind: "add",
        name: `Proposed item ${String(index).padStart(2, "0")}`,
        networkId: network.id,
        marking: "UNCLASSIFIED",
      });
    }
    await openDatasetFile(page, db.export(), "long-proposal.sqlite");
  } finally {
    db.close();
  }
  await showMap(page);
  await page.getByLabel("View", { exact: true }).selectOption({ label: "Compare: Expansion" });
  const proposals = page.locator(".map-proposals");
  const summary = proposals.locator("summary");
  const list = proposals.locator(".map-proposal-list");
  const canvas = page.getByTestId("map-canvas");
  for (const size of [
    { width: 320, height: 548 },
    { width: 1024, height: 425 },
  ]) {
    await page.setViewportSize(size);
    const collapsedHeight = (await canvas.boundingBox())?.height ?? 0;
    await summary.press("Enter");
    await expect(proposals.getByRole("listitem")).toHaveCount(6);
    expect(await list.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
    expect((await canvas.boundingBox())?.height).toBe(collapsedHeight);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(size.width);
    await page.getByRole("button", { name: "Fit map" }).click();
    await expect(summary).toBeVisible();
    await expect(proposals).toHaveAttribute("open", "");
    const drawing = await canvas.boundingBox();
    const drawer = await proposals.boundingBox();
    if (!drawing || !drawer) throw new Error("The comparison map and proposal drawer must be visible.");
    const clearHeight = drawing.y + drawing.height - drawer.y - drawer.height;
    const clearWidth = drawer.x - drawing.x;
    expect(drawing.height).toBeGreaterThanOrEqual(72);
    expect(Math.max(clearHeight, clearWidth)).toBeGreaterThanOrEqual(48);
    const point = {
      x: drawing.x + (clearHeight >= 48 ? drawing.width / 2 : clearWidth / 2),
      y: drawing.y + drawing.height - 12,
    };
    expect(await canvas.evaluate((element, { x, y }) => element.contains(document.elementFromPoint(x, y)), point)).toBe(
      true,
    );
    await page.mouse.click(point.x, point.y);
    const legend = page.getByTestId("map-legend");
    await legend.scrollIntoViewIfNeeded();
    await expect(legend).toBeInViewport();
    await summary.press("Enter");
  }
  await summary.press("Enter");
  const next = proposals.getByRole("button", { name: "Next proposed changes" });
  await next.press("Enter");
  await expect(next).toBeFocused();
  await next.press("Enter");
  await expect(proposals.getByRole("status")).toHaveText("13–13 of 13");
  await expect(proposals.getByRole("button", { name: "Previous proposed changes" })).toBeFocused();
  await proposals.getByRole("button", { name: /Proposed item 13/ }).press("Enter");
  await expect(page.getByRole("region", { name: "Inspect related record" })).toContainText("Proposed item 13");
});

for (const count of [0, 1, 74, 200]) {
  test(`SIM-UX-03 owner review keeps preparation reachable for ${String(count)} services`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 540 });
    const db = await createDataset("Fictional owner review", wasm);
    try {
      const repo = new Repository(db);
      const network = repo.createNetwork({ name: "Branch", kind: "internal", marking: "UNCLASSIFIED" });
      const team = repo.createOrganization({ name: "Operations group" });
      repo.atomic(() => {
        for (let index = 1; index <= count; index++) {
          repo.createService({
            name: `Service ${String(index).padStart(3, "0")}`,
            providerOrgId: team.id,
            networkId: network.id,
            marking: "UNCLASSIFIED",
          });
        }
      });
      await openDatasetFile(page, db.export(), "owner-review.sqlite");
    } finally {
      db.close();
    }
    const dialog = await openAssessment(page, "Prepare owner review");
    await dialog
      .getByRole("combobox", { name: "Organization", exact: true })
      .selectOption({ label: "Operations group" });
    await dialog.getByRole("button", { name: "Preview team scope" }).press("Enter");
    const prepare = dialog.getByRole("button", { name: "Prepare and save review base", exact: true });
    if (count === 0) {
      await expect(dialog.getByRole("alert")).toContainText("A review needs between 1 and 200 services");
      await expect(prepare).toBeHidden();
      return;
    }
    await expect(dialog.getByText(new RegExp(`^${String(count)} services? in scope`))).toBeInViewport();
    await expect(prepare).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Close", exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Back to organizations" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(prepare).toBeFocused();
    if (count > 1) {
      const search = dialog.getByRole("searchbox", { name: "Find services in scope" });
      await search.fill(`Service ${String(count).padStart(3, "0")}`);
      await expect(dialog.getByText(`Service ${String(count).padStart(3, "0")} (Branch) · Provider`)).toBeVisible();
      await expect(dialog.getByText("Service 001 (Branch) · Provider")).toBeHidden();
      await expect(dialog.getByText(new RegExp(`^${String(count)} services in scope`))).toBeVisible();
    }
  });
}

test("SIM-UX-04 changing perspective respects a closed inspector and keeps a valid selection", async ({ page }) => {
  await demo(page);
  const view = page.getByLabel("View", { exact: true });
  const editor = page.getByTestId("editor");
  const canvas = page.getByTestId("map-canvas");
  const find = page.getByLabel("Find on map", { exact: true });
  await view.selectOption({ label: "Compare: Shared planning hub" });
  await find.fill("Chat (Enterprise)");
  await find.press("Enter");
  await expect(editor.getByRole("heading", { name: "Service: Chat" })).toBeVisible();
  await editor.getByRole("button", { name: "Close inspector" }).press("Enter");
  await expect(editor).toBeHidden();
  const fullWidth = (await canvas.boundingBox())?.width ?? 0;
  for (const label of ["As-Is", "To-Be: Shared planning hub", "Compare: Shared planning hub"]) {
    await view.focus();
    await view.selectOption({ label });
    await expect(view.locator("option:checked")).toHaveText(label);
    await expect(editor).toBeHidden();
    await expect(view).toBeFocused();
    await expect.poll(async () => (await canvas.boundingBox())?.width ?? 0).toBe(fullWidth);
  }
  await page
    .getByRole("navigation", { name: "Workspace" })
    .getByRole("button", { name: "Back", exact: true })
    .press("Enter");
  await expect(view.locator("option:checked")).toHaveText("To-Be: Shared planning hub");
  await expect(editor).toBeHidden();
  await expect(view).toBeFocused();
  await expect.poll(async () => (await canvas.boundingBox())?.width ?? 0).toBe(fullWidth);
  await page.getByRole("button", { name: "Show selected record", exact: true }).press("Enter");
  await expect(editor.getByRole("heading", { name: "Service: Chat" })).toBeVisible();
  await view.selectOption({ label: "As-Is" });
  await expect(editor.getByRole("heading", { name: "Service: Chat" })).toBeVisible();

  await view.selectOption({ label: "To-Be: Shared planning hub" });
  await find.fill("Planning Hub (Operations)");
  await find.press("Enter");
  await expect(editor).toContainText("Planned service added");
  await editor.getByRole("button", { name: "Close inspector" }).press("Enter");
  await view.focus();
  await view.selectOption({ label: "As-Is" });
  await expect(view).toHaveValue("as-is");
  await expect(editor).toBeHidden();
  await expect(view).toBeFocused();
  await expect(page.getByRole("button", { name: "Show selected record", exact: true })).toBeHidden();
});
