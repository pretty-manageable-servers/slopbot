import { Markdown } from "agentic-ui-kit";
import { Tab, TabList, TabPanel, Tabs } from "slop-ui-components";
import { ChevronRight, Scale } from "lucide-react";
import { useState } from "react";
import type { Draft } from "../events";

/** The Pro drafts under the final reply: one quiet line, and behind it a tab per draft. */
export function DraftsFold({ drafts }: { drafts: Draft[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-1 flex flex-col gap-2 text-sm text-muted">
      <button type="button" className="flex w-fit cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-sm text-muted" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Scale aria-hidden className="size-3.5 shrink-0" />
        Pro · compared {drafts.length} {drafts.length === 1 ? "draft" : "drafts"}
        <ChevronRight aria-hidden className={`size-3.5 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
      </button>
      {open && (
        <div className="rounded-chat-sm border border-divider p-2">
          <Tabs>
            <TabList aria-label="Pro drafts" className="data-[orientation=horizontal]:px-0">
              {drafts.map((draft) => <Tab key={draft.label} id={draft.label} className="first:pl-0">{draft.label}</Tab>)}
            </TabList>
            {drafts.map((draft) => (
              <TabPanel key={draft.label} id={draft.label} className="max-h-80 overflow-y-auto pt-2 text-sm text-muted">
                <Markdown className="text-sm text-muted">{draft.text}</Markdown>
              </TabPanel>
            ))}
          </Tabs>
        </div>
      )}
    </div>
  );
}
