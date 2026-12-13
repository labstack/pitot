import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within, waitFor } from "storybook/test";
import { ingestToken } from "./catalog/fixtures";
import { Product, pageParameters } from "./catalog/product";
const meta = { id: "pages-settings", title: "Pages/Settings", component: Product, args: { path: "/settings" }, parameters: { ...pageParameters, docs: { ...pageParameters.docs, description: { component: "The shipping telemetry connection screen, with a fictional TLS endpoint, named ingest tokens, and connected agent." } }, } } satisfies Meta<typeof Product>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Connected: Story = { play: async ({ canvas }) => {
  await expect(await canvas.findByRole("heading", { name: "Connect telemetry" })).toBeVisible();
  await expect(await canvas.findByText("Operations assistant")).toBeVisible();
  await expect(canvas.getByRole("textbox", { name: "Endpoint" })).toHaveAttribute("readonly");
  await expect(canvas.getByRole("button", { name: "Copy endpoint" })).toBeVisible();
  await expect(canvas.getByRole("button", { name: "Copy authorization" })).toBeVisible();
  const sections = within(canvas.getByRole("navigation", { name: "Settings sections" }));
  await expect(sections.getByRole("link", { name: "Telemetry" })).toHaveAttribute("aria-current", "location");
  const agents = sections.getByRole("link", { name: "Connected agents" });
  const section = canvas.getByRole("heading", { name: "Connected agents", level: 2 }).closest("section");
  await expect(agents).toHaveAttribute("href", `#${section?.id}`);
  await expect(sections.getByRole("link", { name: "Ingest tokens" })).toHaveAttribute("href", "/settings/ingest");
} };

export const CreatedToken: Story = { args: { path: "/settings/ingest" }, play: async ({ canvas, userEvent }) => {
  await userEvent.type(await canvas.findByLabelText("Token name"), "edge-collector");
  await userEvent.click(canvas.getByRole("button", { name: "Create token" }));
  await waitFor(() => expect(canvas.getByText("Save this token now")).toBeVisible());
  await expect(canvas.getAllByText(new RegExp(`INGEST_TOKEN=${ingestToken}`))[0]).toBeVisible();
  await expect(canvas.getByRole("button", { name: "Copy token" })).toBeVisible();
} };

export const CreatedTokenWithOverride: Story = { play: async ({ canvas, userEvent }) => {
  await userEvent.type(await canvas.findByLabelText("Endpoint override"), "https://custom.example.test:4317");
  await userEvent.click(canvas.getByRole("link", { name: /^Ingest tokens$/ }));
  await userEvent.type(await canvas.findByLabelText("Token name"), "edge-collector");
  await userEvent.click(canvas.getByRole("button", { name: "Create token" }));
  await expect(await canvas.findByText(/endpoint: "https:\/\/custom\.example\.test:4317"/)).toBeVisible();
} };

export const RevokeToken: Story = { args: { path: "/settings/ingest" }, play: async ({ canvas, userEvent }) => {
  const revoke = await canvas.findAllByRole("button", { name: "Revoke" });
  await userEvent.click(revoke[0]);
  const dialog = within(await within(document.body).findByRole("dialog", { name: "Revoke default?" }));
  await waitFor(() => expect(dialog.getByText("Collectors using this token lose access immediately. Other tokens keep working. You can't undo this.")).toBeVisible());
  await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(document.querySelector(".mantine-Modal-content")).not.toBeInTheDocument());
} };

export const IdentityProviderRoles: Story = { parameters: { scenario: { accountOwnership: "identity_provider_roles" } }, play: async ({ canvas }) => {
  await expect(await canvas.findByText("Your identity provider assigns roles")).toBeVisible();
} };

export const IdentityProviderRolesNoProvisioning: Story = { parameters: { scenario: { accountOwnership: "identity_provider_roles_no_provisioning" } }, play: async ({ canvas }) => {
  await expect(await canvas.findByText("New users need an account before signing in")).toBeVisible();
} };

export const IdentityProviderDirectory: Story = { parameters: { scenario: { accountOwnership: "identity_provider_directory" } }, play: async ({ canvas }) => {
  await expect(await canvas.findByText("Your identity provider manages accounts")).toBeVisible();
} };

export const ChatDisabled: Story = { parameters: { scenario: { chatDisabled: true } }, play: async ({ canvas }) => {
  await expect(await canvas.findByText("Chat is off")).toBeVisible();
} };

export const Ingest: Story = { args: { path: "/settings/ingest" }, play: async ({ canvas }) => {
  const trail = within(await canvas.findByRole("navigation", { name: "Breadcrumb" }));
  await expect(trail.getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/settings");
  await expect(trail.getByText("Ingest tokens")).toHaveAttribute("aria-current", "page");
  await expect(await canvas.findByRole("table", { name: "Ingest tokens" })).toBeVisible();
  await expect(canvas.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  await expect(canvas.queryByRole("heading", { name: "Connect telemetry" })).not.toBeInTheDocument();
} };
