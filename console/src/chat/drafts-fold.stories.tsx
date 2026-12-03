import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { DraftsFold } from "./drafts-fold";

/** The Pro drafts under a reply: collapsed to one line, opened to tabs. */
const meta = {
  title: "Chat/DraftsFold",
  component: DraftsFold,
  tags: ["autodocs"],
  args: {
    drafts: [
      { label: "Draft 1", text: "Usually a **missing index**.\n\n- Check the plan\n- Add the index" },
      { label: "Draft 2", text: "Look at the query plan first, then at table statistics." },
      { label: "Draft 3", text: Array.from({ length: 30 }, (_, i) => `Line ${i + 1} of a long draft.`).join("\n\n") },
    ],
  },
  decorators: [(Story) => <div className="max-w-xl p-4"><Story /></div>],
} satisfies Meta<typeof DraftsFold>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Collapsed: Story = {};

export const Open: Story = {
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await userEvent.click(view.getByRole("button", { name: /compared 3 drafts/ }));
    await expect(view.getByText("Check the plan")).toBeVisible();
    await userEvent.click(view.getByRole("tab", { name: "Draft 2" }));
    await expect(view.getByText(/table statistics/)).toBeVisible();
  },
};
