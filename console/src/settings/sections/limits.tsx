// Usage & limits (Slopbot team only): what each user may spend, model prices, replies to other bots, scheduled task
// caps, project caps, and lifetime usage. Ported from the old console's Bot admin and Users tab (web/app.js 473-660, 966-1024).
// Money, number and range rules are in limits-format.ts.
import { queryOptions, useMutation, useQueryClient, useSuspenseQuery, type QueryKey } from "@tanstack/react-query";
import { Avatar, Badge, Button, confirm, DataTable, NumberField, ProgressBar, SettingsGroup, SettingsRow, TextField } from "slop-ui-components";
import { useState } from "react";
import { get, post } from "../../api";
import type { AssistantLimits, BotReplies, LimitsView, ModelPrice, Prices, ProjectLimits, ScheduleLimits, UsageRow, UsageTotals } from "../../api-types";
import { adminMeQuery } from "../../data";
import { notify, notifyError } from "../../ui/feedback";
import {
  ASSISTANT_RULES, BOT_REPLY_RULES, LIMITS_RULES, PRICE_RULES, PROJECT_RULES, SCHEDULE_RULES, botRepliesBody, botRepliesForm, botRepliesIssues, checkFields,
  costText, count, dollarsOf, iconUrl, limitsBody, megabytesOf, modelError, money, priceBody, priceLabel, projectsBody, projectsForm, scheduleBody, sharePercent,
  type AssistantForm, type BotRepliesForm, type Issues, type LimitsForm, type PriceForm, type ProjectsForm, type ScheduleForm,
} from "./limits-format";

// The bot's admin routes (src/admin-panel.ts). Each POST answers the view its GET gives, and the answer goes into the cache.
// api-types' ScheduleLimits leaves out `default`, which the bot sends with it (admin-panel.ts scheduleLimits()).
type ScheduleView = ScheduleLimits & { default: ScheduleLimits };
type AssistantView = AssistantLimits & { default: AssistantLimits };
// The bot sends the defaults as `defaults` with the project limits (admin-panel.ts projectLimits()).
type ProjectsView = ProjectLimits & { defaults: ProjectLimits };
type PriceRow = Prices["models"][number];
type ServerUsage = UsageTotals["servers"][number];
type ModelUsage = UsageTotals["models"][number];
type PriceKey = keyof PriceForm;

const limitsQuery = queryOptions({ queryKey: ["admin", "limits"], queryFn: () => get<LimitsView>("/api/admin/limits") });
const pricesQuery = queryOptions({ queryKey: ["admin", "prices"], queryFn: () => get<Prices>("/api/admin/prices") });
const botRepliesQuery = queryOptions({ queryKey: ["admin", "bot-replies"], queryFn: () => get<BotReplies>("/api/admin/bot-replies") });
const schedulesQuery = queryOptions({ queryKey: ["admin", "schedule-limits"], queryFn: () => get<ScheduleView>("/api/admin/schedule-limits") });
const assistantQuery = queryOptions({ queryKey: ["admin", "assistant-limits"], queryFn: () => get<AssistantView>("/api/admin/assistant-limits") });
const projectsQuery = queryOptions({ queryKey: ["admin", "project-limits"], queryFn: () => get<ProjectsView>("/api/admin/project-limits") });
const totalsQuery = queryOptions({ queryKey: ["admin", "usage-total"], queryFn: () => get<UsageTotals>("/api/admin/usage/total") });

const PRICE_FIELDS: [PriceKey, string][] = [["input", "Input"], ["cached_input", "Cached input"], ["output", "Output"]];
const PRICE_LABELS: Record<string, string> = { model: "Model", input: "Input", cached_input: "Cached input", output: "Output" };

const limitsForm = (view: LimitsView): LimitsForm => ({ five: dollarsOf(view.five_hour_cost_micros), week: dollarsOf(view.week_cost_micros), grace: view.grace_percent });
const pricesForm = (price: ModelPrice): PriceForm => ({ input: dollarsOf(price.input), cached_input: dollarsOf(price.cached_input), output: dollarsOf(price.output) });
const scheduleForm = (view: ScheduleLimits): ScheduleForm => ({
  perServer: view.perServer, perUser: view.perUser, minMessage: view.minMinutes.message, minPrompt: view.minMinutes.prompt, minTool: view.minMinutes.tool,
});
const assistantForm = (view: AssistantLimits): AssistantForm => ({ ...view });
const BLANK_PRICES: PriceForm = { input: Number.NaN, cached_input: Number.NaN, output: Number.NaN };

/** A save to one admin route. Its answer is the route's new view, so it goes straight into the cache. */
function useSave<T>(path: string, key: QueryKey) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: object) => post<T>(path, body),
    onSuccess: (view) => { client.setQueryData(key, view); notify("Saved."); },
    onError: notifyError,
  });
}

export default function Limits() {
  const { data: me } = useSuspenseQuery(adminMeQuery);
  const canEdit = me?.canEdit ?? false;
  return (
    <>
      <CostLimits canEdit={canEdit} />
      <ModelPrices canEdit={canEdit} />
      <BotReplyLimits canEdit={canEdit} />
      <ScheduleCaps canEdit={canEdit} />
      <AssistantCaps canEdit={canEdit} />
      <ProjectCaps canEdit={canEdit} />
      <TotalUsage />
    </>
  );
}

function CostLimits({ canEdit }: { canEdit: boolean }) {
  const { data } = useSuspenseQuery(limitsQuery);
  const save = useSave<LimitsView>("/api/admin/limits", limitsQuery.queryKey);
  const [form, setForm] = useState(() => limitsForm(data));
  const [tried, setTried] = useState(false);
  const issues = checkFields(form, LIMITS_RULES);
  const submit = () => {
    setTried(true);
    if (Object.keys(issues).length) return;
    save.mutate(limitsBody(form), { onSuccess: (view) => setForm(limitsForm(view)) });
  };
  const shown = tried ? issues : {};
  const defaults = data.defaults;
  return (
    <SettingsGroup title="Usage limits" description="For each user, across all servers. Zero means no limit." actions={canEdit && <Button variant="secondary" size="sm" onPress={submit} isDisabled={save.isPending}>Save</Button>}>
      <SettingsRow label="5-hour limit" description={`In dollars. Default ${money(defaults.five_hour_cost_micros)}.`}>
        <NumberField aria-label="5-hour limit" value={form.five} errorMessage={shown.five} onChange={(five) => setForm({ ...form, five })} isDisabled={!canEdit} />
      </SettingsRow>
      <SettingsRow label="Weekly limit" description={`In dollars. Default ${money(defaults.week_cost_micros)}.`}>
        <NumberField aria-label="Weekly limit" value={form.week} errorMessage={shown.week} onChange={(week) => setForm({ ...form, week })} isDisabled={!canEdit} />
      </SettingsRow>
      <SettingsRow label="Grace percent" description={`Default ${defaults.grace_percent}%.`}>
        <NumberField aria-label="Grace percent" value={form.grace} errorMessage={shown.grace} onChange={(grace) => setForm({ ...form, grace })} isDisabled={!canEdit} />
      </SettingsRow>
    </SettingsGroup>
  );
}

/** Model prices: each row edits inline. Reset removes the override, so the default applies again. */
function ModelPrices({ canEdit }: { canEdit: boolean }) {
  const { data } = useSuspenseQuery(pricesQuery);
  const save = useSave<Prices>("/api/admin/prices", pricesQuery.queryKey);
  const [edit, setEdit] = useState<{ model: string; form: PriceForm; tried: boolean } | null>(null);
  const [added, setAdded] = useState({ model: "", form: BLANK_PRICES, tried: false });
  const editIssues = edit?.tried ? checkFields(edit.form, PRICE_RULES) : {};
  const modelProblem = modelError(added.model);
  const addIssues: Issues<"model" | PriceKey> = { ...checkFields(added.form, PRICE_RULES), ...(modelProblem ? { model: modelProblem } : {}) };
  const addError = added.tried ? Object.entries(addIssues).map(([field, message]) => `${PRICE_LABELS[field]}: ${message}`).join(" ") : undefined;

  const saveEdit = () => {
    if (!edit) return;
    setEdit({ ...edit, tried: true });
    if (Object.keys(checkFields(edit.form, PRICE_RULES)).length) return;
    save.mutate(priceBody(edit.model, edit.form), { onSuccess: () => setEdit(null) });
  };
  const addModel = () => {
    setAdded({ ...added, tried: true });
    if (Object.keys(addIssues).length) return;
    save.mutate(priceBody(added.model.trim(), added.form), { onSuccess: () => setAdded({ model: "", form: BLANK_PRICES, tried: false }) });
  };
  const resetPrice = async (model: string) => {
    if (!await confirm({ title: "Reset the price?", description: `The override for ${model} is removed. The default price applies again.`, confirmLabel: "Reset", destructive: true })) return;
    save.mutate({ model, remove: true });
  };

  const fallback = data.fallback;
  return (
    <SettingsGroup
      title="Model prices"
      description={`Dollars per 1 million tokens, for all servers. Each model starts at its default: the configured price, or the fallback (${priceLabel(fallback.input)} input, ${priceLabel(fallback.cached_input)} cached input, ${priceLabel(fallback.output)} output) when none is set.`}
    >
      <DataTable
        phoneLayout="cards"
        aria-label="Model prices"
        rows={data.models}
        rowKey={(row) => row.model}
        emptyState="No models yet."
        columns={[
          { id: "model", header: "Model", cell: (row) => <span className="flex items-center gap-2"><code>{row.model}</code>{row.override && <Badge>Override</Badge>}</span> },
          ...PRICE_FIELDS.map(([key, label]) => ({
            id: key, header: label, align: "end" as const,
            cell: (row: PriceRow) => edit?.model === row.model ? (
              <span className="inline-flex flex-col items-end gap-1">
                <NumberField aria-label={`${label} for ${row.model}`} value={edit.form[key]} onChange={(value) => setEdit({ ...edit, form: { ...edit.form, [key]: value } })} className="w-24" />
                {editIssues[key] && <span role="alert" className="text-ui-sm text-danger">{editIssues[key]}</span>}
              </span>
            ) : <PriceText row={row} field={key} />,
          })),
          { id: "source", header: "Source", cell: (row) => <span className="text-muted">{row.default.source === "fallback" ? "Fallback" : "Config"}</span> },
          ...(canEdit ? [{
            id: "actions", header: <span className="sr-only">Actions</span>, align: "end" as const,
            cell: (row: PriceRow) => (
              <span className="flex justify-end gap-1">
                {edit?.model === row.model ? (
                  <>
                    <Button variant="secondary" size="sm" onPress={saveEdit} isDisabled={save.isPending}>Save</Button>
                    <Button variant="ghost" size="sm" onPress={() => setEdit(null)}>Cancel</Button>
                  </>
                ) : (
                  <>
                    <Button variant="ghost" size="sm" onPress={() => setEdit({ model: row.model, form: pricesForm(row.override ?? row.default), tried: false })}>Edit</Button>
                    {row.override && <Button variant="ghost" size="sm" onPress={() => resetPrice(row.model)}>Reset</Button>}
                  </>
                )}
              </span>
            ),
          }] : []),
        ]}
      />
      {canEdit && (
        <SettingsRow label="Add a model" layout="stacked" description="Sets an override for a model that is not in the list.">
          <div className="flex flex-wrap items-end gap-2">
            <TextField aria-label="Model ID" value={added.model} onChange={(model) => setAdded({ ...added, model })} placeholder="Model ID" errorMessage={addError} className="w-52" />
            {PRICE_FIELDS.map(([key, label]) => (
              <NumberField key={key} aria-label={`${label} price for the new model`} value={added.form[key]} onChange={(value) => setAdded({ ...added, form: { ...added.form, [key]: value } })} className="w-24" />
            ))}
            <Button variant="secondary" size="sm" onPress={addModel} isDisabled={save.isPending}>Add</Button>
          </div>
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}

/** The price in use. With an override that differs, the default is struck through and the override is bold. */
function PriceText({ row, field }: { row: PriceRow; field: PriceKey }) {
  if (!row.override || row.override[field] === row.default[field]) return <>{priceLabel(row.default[field])}</>;
  return (
    <>
      <s className="text-muted">{priceLabel(row.default[field])}</s> <strong className="font-semibold">{priceLabel(row.override[field])}</strong>
    </>
  );
}

/** Replies to other bots, per channel. An optional temporary limit replaces this one for "Lasts" minutes. */
function BotReplyLimits({ canEdit }: { canEdit: boolean }) {
  const { data } = useSuspenseQuery(botRepliesQuery);
  const save = useSave<BotReplies>("/api/admin/bot-replies", botRepliesQuery.queryKey);
  const [form, setForm] = useState<BotRepliesForm>(() => botRepliesForm(data));
  const [tried, setTried] = useState(false);
  const issues = botRepliesIssues(form);
  const shown = tried ? issues : {};
  const saved = (view: BotReplies) => setForm(botRepliesForm(view));

  const submit = () => {
    setTried(true);
    if (Object.keys(issues).length) return;
    save.mutate(botRepliesBody(form), { onSuccess: saved });
  };
  const endTemporary = () => {
    setTried(true);
    if (Object.keys(checkFields(form, BOT_REPLY_RULES)).length) return;
    save.mutate({ replies: form.replies, minutes: form.minutes, temporary: null }, { onSuccess: saved });
  };

  const temporary = data.temporary;
  const defaults = data.default;
  const temporaryText = temporary
    ? `Now: ${temporary.replies} in ${temporary.minutes} minutes until ${new Date(temporary.until).toLocaleString()}. Then the limit above comes back.`
    : "None. A temporary limit replaces the limit above for some time, then the limit above comes back.";
  return (
    <SettingsGroup
      title="Bot replies"
      description={`For all servers, counted for each channel. Default: ${defaults.replies} in ${defaults.minutes} minutes. Zero replies stops all replies to bots.`}
      actions={canEdit && <Button variant="secondary" size="sm" onPress={submit} isDisabled={save.isPending}>Save</Button>}
    >
      <SettingsRow label="Replies" description="Replies allowed in the window below.">
        <NumberField aria-label="Replies" value={form.replies} errorMessage={shown.replies} onChange={(replies) => setForm({ ...form, replies })} isDisabled={!canEdit} />
      </SettingsRow>
      <SettingsRow label="Minutes" description="The window the replies count in.">
        <NumberField aria-label="Minutes" value={form.minutes} errorMessage={shown.minutes} onChange={(minutes) => setForm({ ...form, minutes })} isDisabled={!canEdit} />
      </SettingsRow>
      <SettingsRow label="Temporary limit" description={temporaryText}>
        {canEdit && temporary && <Button variant="outline" size="sm" onPress={endTemporary} isDisabled={save.isPending}>End temporary limit</Button>}
      </SettingsRow>
      <SettingsRow label="Temporary replies">
        <NumberField aria-label="Temporary replies" value={form.tempReplies} errorMessage={shown.tempReplies} onChange={(tempReplies) => setForm({ ...form, tempReplies })} isDisabled={!canEdit} />
      </SettingsRow>
      <SettingsRow label="Temporary minutes">
        <NumberField aria-label="Temporary minutes" value={form.tempMinutes} errorMessage={shown.tempMinutes} onChange={(tempMinutes) => setForm({ ...form, tempMinutes })} isDisabled={!canEdit} />
      </SettingsRow>
      <SettingsRow label="Lasts (minutes)" description="How long the temporary limit lasts. Empty leaves the temporary limit as it is.">
        <NumberField aria-label="Lasts (minutes)" value={form.tempFor} errorMessage={shown.tempFor} onChange={(tempFor) => setForm({ ...form, tempFor })} isDisabled={!canEdit} />
      </SettingsRow>
    </SettingsGroup>
  );
}

/** Scheduled tasks: caps per server and per user, and the shortest interval for each kind of run. */
function ScheduleCaps({ canEdit }: { canEdit: boolean }) {
  const { data } = useSuspenseQuery(schedulesQuery);
  const save = useSave<ScheduleView>("/api/admin/schedule-limits", schedulesQuery.queryKey);
  const [form, setForm] = useState(() => scheduleForm(data));
  const [tried, setTried] = useState(false);
  const issues = checkFields(form, SCHEDULE_RULES);
  const submit = () => {
    setTried(true);
    if (Object.keys(issues).length) return;
    save.mutate(scheduleBody(form), { onSuccess: (view) => setForm(scheduleForm(view)) });
  };
  const shown = tried ? issues : {};
  const defaults = data.default;
  const rows: { key: keyof ScheduleForm; label: string; help: string }[] = [
    { key: "perServer", label: "Per server", help: `Default ${defaults.perServer}.` },
    { key: "perUser", label: "Per user", help: `Default ${defaults.perUser}.` },
    { key: "minMessage", label: "Minimum minutes: message", help: `Default ${defaults.minMinutes.message}.` },
    { key: "minPrompt", label: "Minimum minutes: prompt", help: `Default ${defaults.minMinutes.prompt}.` },
    { key: "minTool", label: "Minimum minutes: tool", help: `Default ${defaults.minMinutes.tool}.` },
  ];
  return (
    <SettingsGroup title="Schedules" description="For all servers. Caps the scheduled tasks each server and user may have, and how often each kind may run." actions={canEdit && <Button variant="secondary" size="sm" onPress={submit} isDisabled={save.isPending}>Save</Button>}>
      {rows.map(({ key, label, help }) => (
        <SettingsRow key={key} label={label} description={help}>
          <NumberField aria-label={label} errorMessage={shown[key]} value={form[key]} onChange={(value) => setForm({ ...form, [key]: value })} isDisabled={!canEdit} />
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}

/** Assistant (Bud): sprout and approval caps, the shortest wake interval and the mention debounce, for all servers. */
function AssistantCaps({ canEdit }: { canEdit: boolean }) {
  const { data } = useSuspenseQuery(assistantQuery);
  const save = useSave<AssistantView>("/api/admin/assistant-limits", assistantQuery.queryKey);
  const [form, setForm] = useState(() => assistantForm(data));
  const [tried, setTried] = useState(false);
  const issues = checkFields(form, ASSISTANT_RULES);
  const submit = () => {
    setTried(true);
    if (Object.keys(issues).length) return;
    save.mutate({ ...form }, { onSuccess: (view) => setForm(assistantForm(view)) });
  };
  const shown = tried ? issues : {};
  const defaults = data.default;
  const rows: { key: keyof AssistantForm; label: string; help: string }[] = [
    { key: "maxActiveTasks", label: "Active sprouts", help: `Default ${defaults.maxActiveTasks}. From 0 to 100.` },
    { key: "minWakeMinutes", label: "Shortest wake interval (minutes)", help: `Default ${defaults.minWakeMinutes}. From 15 to 10080.` },
    { key: "maxPendingApprovals", label: "Pending approvals", help: `Default ${defaults.maxPendingApprovals}. From 1 to 200.` },
    { key: "approvalTtlHours", label: "Approval lifetime (hours)", help: `Default ${defaults.approvalTtlHours}. From 1 to 720.` },
    { key: "mentionDebounceMinutes", label: "Mention debounce (minutes)", help: `Default ${defaults.mentionDebounceMinutes}. From 0 to 1440.` },
  ];
  return (
    <SettingsGroup title="Assistant" description="For all servers. Caps the sprouts and pending approvals of the Bud assistant, how often a sprout may wake, and how long a mention waits before Bud answers." actions={canEdit && <Button variant="secondary" size="sm" onPress={submit} isDisabled={save.isPending}>Save</Button>}>
      {rows.map(({ key, label, help }) => (
        <SettingsRow key={key} label={label} description={help}>
          <NumberField aria-label={label} errorMessage={shown[key]} value={form[key]} onChange={(value) => setForm({ ...form, [key]: value })} isDisabled={!canEdit} />
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}

/** Projects: how many each user may have, and how many files and megabytes each project may hold, for all servers. */
function ProjectCaps({ canEdit }: { canEdit: boolean }) {
  const { data } = useSuspenseQuery(projectsQuery);
  const save = useSave<ProjectsView>("/api/admin/project-limits", projectsQuery.queryKey);
  const [form, setForm] = useState(() => projectsForm(data));
  const [tried, setTried] = useState(false);
  const issues = checkFields(form, PROJECT_RULES);
  const submit = () => {
    setTried(true);
    if (Object.keys(issues).length) return;
    save.mutate(projectsBody(form), { onSuccess: (view) => setForm(projectsForm(view)) });
  };
  const shown = tried ? issues : {};
  const defaults = data.defaults;
  const rows: { key: keyof ProjectsForm; label: string; help: string }[] = [
    { key: "projects", label: "Projects per user", help: `Default ${defaults.maxProjects}.` },
    { key: "files", label: "Files per project", help: `Default ${defaults.maxFiles}.` },
    { key: "fileMb", label: "MB per file", help: `In megabytes. Default ${megabytesOf(defaults.maxFileBytes)}.` },
    { key: "projectMb", label: "MB per project", help: `In megabytes. Default ${megabytesOf(defaults.maxProjectBytes)}.` },
  ];
  return (
    <SettingsGroup title="Projects" description="For all servers. Caps the projects each user may have, and the files and size of each project." actions={<Button variant="secondary" size="sm" onPress={submit} isDisabled={!canEdit || save.isPending}>Save</Button>}>
      {rows.map(({ key, label, help }) => (
        <SettingsRow key={key} label={label} description={help}>
          <NumberField aria-label={label} errorMessage={shown[key]} value={form[key]} onChange={(value) => setForm({ ...form, [key]: value })} isDisabled={!canEdit} />
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}

/** Lifetime usage over all servers: the total, then the top servers and models by cost. */
function TotalUsage() {
  const { data } = useSuspenseQuery(totalsQuery);
  const total = data.total;
  const share = (row: UsageRow) => sharePercent(row.cost_micros, total.cost_micros);
  const numbers = [
    { id: "requests", header: "Requests", numeric: true, cell: (row: UsageRow) => count(row.requests) },
    { id: "tokens", header: "Total tokens", numeric: true, cell: (row: UsageRow) => count(row.total_tokens) },
    { id: "cost", header: "Cost ($)", numeric: true, cell: (row: UsageRow) => costText(row.cost_micros) },
    { id: "share", header: "Share of cost", align: "end" as const, cell: (row: UsageRow) => <ProgressBar aria-label="Share of cost" value={share(row)} showValue className="w-32" /> },
  ];
  return (
    <SettingsGroup title="Total usage" description="Lifetime totals for every server. Total tokens is input (uncached) plus input (cached) plus output. The server and model tables show the top 10 by cost.">
      <DataTable phoneLayout="cards" aria-label="Total usage, all servers" rows={[total]} rowKey={() => "all"} columns={numbers.slice(0, 3)} />
      <DataTable
        phoneLayout="cards"
        aria-label="Usage by server"
        rows={data.servers}
        rowKey={(row) => row.server}
        emptyState="No usage yet."
        columns={[{ id: "server", header: "Server", cell: (row) => <span className="flex items-center gap-2"><Avatar name={row.name} src={iconUrl(row.icon) ?? undefined} className="size-5 rounded-md" />{row.name}</span> }, ...numbers]}
      />
      <DataTable
        phoneLayout="cards"
        aria-label="Usage by model"
        rows={data.models}
        rowKey={(row) => row.model}
        emptyState="No usage yet."
        columns={[{ id: "model", header: "Model", cell: (row) => <code>{row.model}</code> }, ...numbers]}
      />
    </SettingsGroup>
  );
}
