import { MantineProvider } from "@mantine/core";
import { within } from "@testing-library/dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { VariableBar } from "./variable-bar";

it("shows original variable names when their rendered labels would collide", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MantineProvider>
      <VariableBar variables={[
        { name: "service_name", kind: "constant", value: "checkout" },
        { name: "service__name", kind: "constant", value: "payments" },
        { name: "environment_name", kind: "constant", value: "production" },
      ]} vars={{}} options={{}} onChange={() => undefined} />
    </MantineProvider>));
    const ui = within(container);
    expect(ui.getByRole<HTMLInputElement>("textbox", { name: "service_name" }).value).toBe("checkout");
    expect(ui.getByRole<HTMLInputElement>("textbox", { name: "service__name" }).value).toBe("payments");
    expect(ui.getByRole<HTMLInputElement>("textbox", { name: "Environment name" }).value).toBe("production");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
