// Jarl: hand it a job, follow each job's flow and reasons, answer its questions, stop a job, and
// grant or revoke its approval power per project. Approvals, permissions and budgets are only
// linked to: they are decided in the inspector and on Quality & approvals, as without Jarl.
import {
  Badge,
  Button,
  Callout,
  Card,
  Cluster,
  DataTable,
  Disclosure,
  EmptyState,
  Field,
  KeyValue,
  Link,
  Page,
  PageHeader,
  RecordList,
  RecordRow,
  Select,
  SkeletonCard,
  SplitView,
  Stack,
  StatusPill,
  Textarea,
  Timeline,
  Timestamp,
  type Column,
} from "@factory/ui";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useHeimdall } from "../app/context";
import { LearnMore, Reasons } from "../components/app";
import type { R } from "../lib/api";
import { navigate, setParams, useRoute } from "../lib/router";
import { AccessCallout, ownReasons } from "./AccessCallout";
import { confidenceLabel, stewardProjects } from "./autonomyState";
import {
  actorName,
  attemptKeys,
  answerFallback,
  flowSteps,
  gatesOf,
  grantOn,
  isOpen,
  jarlBlock,
  jobStatus,
  jobsQuery,
  mergeJobs,
  RECENT_JOBS,
  needAnswer,
  needTarget,
  phaseLabel,
  replyAfter,
  sendFailureTitle,
  shownJobs,
  type FlowStep,
} from "./jarlState";
import { poller } from "./poll";
import { actionBlock } from "./workflowState";

/** Sindri refuses longer messages. */
const MESSAGE_LIMIT = 8000;
const JOBS_SHOWN = 12;
const LOG_SHOWN = 10;

/**
 * One read, repeated whenever a new snapshot arrives (about every 3 s), so the page follows the
 * app's own refresh. A failed read keeps the last answer; another path starts empty.
 */
function useLive(path: string | null) {
  const { api, state } = useHeimdall();
  const [read, setRead] = useState<{
    path: string | null;
    data: R | null;
    error: (Error & R) | null;
    at: Date | null;
  }>({ path: null, data: null, error: null, at: null });
  const poll = useRef<{ tick: () => void } | null>(null);
  useEffect(() => {
    if (!path) return;
    const p = poller(
      () => api(path),
      (data) => setRead({ path, data, error: null, at: new Date() }),
      (error) =>
        setRead((old) =>
          old.path === path
            ? { ...old, error }
            : { path, data: null, error, at: null },
        ),
    );
    poll.current = p;
    p.tick();
    return () => {
      poll.current = null;
      p.stop();
    };
  }, [api, path]);
  useEffect(() => poll.current?.tick(), [state?.generatedAt]);
  const current = read.path === path ? read : null;
  return {
    data: current?.data ?? null,
    error: current?.error ?? null,
    at: current?.at ?? null,
    refresh: () => poll.current?.tick(),
  };
}

/**
 * Sends a message to Jarl. It needs no dialog: nothing it says can approve, grant or raise a
 * limit. A resend after an unknown outcome keeps its key, so Jarl gets the message once.
 */
function useTellJarl() {
  const { api } = useHeimdall();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<{ message: string; retryable?: boolean } | null>(null);
  // Per body: the fallback form of an answer keeps its own key across resends too.
  const keys = useRef(attemptKeys());
  async function tell(
    first: Said,
    /** Another way to send it after a refusal, or why it cannot be sent; nothing to give up. */
    fallback?: (
      failure: Error & R,
      sent: Said,
    ) => { body: Said } | { message: string } | null,
  ): Promise<R | null> {
    if (busy) return null;
    setBusy(true);
    setError(null);
    try {
      for (let body: Said = first; ; ) {
        const payload = JSON.stringify({
          action: "jarl.message",
          id: body.jobId ?? "jarl",
          reason: body.jobId ? `Message to Jarl on ${body.jobId}` : "Job for Jarl",
          body,
        });
        try {
          const { result } = await api("commands", {
            method: "POST",
            headers: { "idempotency-key": keys.current.key(payload) },
            body: payload,
          });
          keys.current.settle(payload);
          return result ?? {};
        } catch (e) {
          const failure = e as Error & R;
          // Refused for good: the same words sent later are a new message.
          if (failure.status && !failure.retryable) keys.current.settle(payload);
          const next = fallback?.(failure, body) ?? null;
          if (next && "body" in next && body === first) {
            body = next.body;
            continue;
          }
          setError(
            next && "message" in next
              ? { message: next.message }
              : {
                  message: failure.message,
                  // No answer at all is an unknown outcome too.
                  retryable: !!failure.retryable || !failure.status,
                },
          );
          return null;
        }
      }
    } finally {
      setBusy(false);
    }
  }
  return { tell, busy, error };
}

type Said = { message: string; jobId?: string; projectId?: string; needId?: string };

/** A message field with its Send button; ⌘↩ or Ctrl+↩ sends. Cleared once Jarl has the message. */
function MessageBox({
  label,
  hint,
  placeholder,
  send,
  why = "",
  fill,
  rows = 2,
  build,
  fallback,
  onSend,
  onReply,
  children,
}: {
  label: string;
  hint?: string;
  placeholder?: string;
  send: string;
  /** Why it cannot be sent, besides an empty field. */
  why?: string;
  /** Offered as a one-click text, for a question with a recommendation. */
  fill?: string | null;
  rows?: number;
  build: (text: string) => Said;
  fallback?: Parameters<ReturnType<typeof useTellJarl>["tell"]>[1];
  /** Just before the message goes out. */
  onSend?: () => void;
  onReply: (reply: R) => void;
  children?: ReactNode;
}) {
  const { session } = useHeimdall();
  const { tell, busy, error } = useTellJarl();
  const [text, setText] = useState("");
  const blocked =
    jarlBlock(session) ||
    why ||
    (!text.trim()
      ? "Write something first."
      : build(text).message.length > MESSAGE_LIMIT
        ? `Shorten this: Jarl reads up to ${MESSAGE_LIMIT.toLocaleString("en-US")} characters.`
        : "");
  async function submit() {
    if (blocked || busy) return;
    onSend?.();
    const reply = await tell(build(text), fallback);
    if (!reply) return;
    setText("");
    onReply(reply);
  }
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    void submit();
  };
  return (
    <Stack gap={3}>
      <Field label={label} hint={hint}>
        <Textarea
          rows={rows}
          value={text}
          readOnly={busy}
          placeholder={placeholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
        />
      </Field>
      <Cluster gap={2}>
        <Button
          variant="primary"
          loading={busy}
          disabledReason={(!busy && blocked) || undefined}
          onClick={() => void submit()}
        >
          {busy ? "Jarl is reading…" : send}
        </Button>
        {fill && (
          <Button disabled={busy} onClick={() => setText(fill)}>
            Use recommendation
          </Button>
        )}
        {children}
      </Cluster>
      {error && (
        <Callout
          tone={error.retryable ? "warning" : "danger"}
          title={sendFailureTitle(error)}
        >
          {error.message}
        </Callout>
      )}
    </Stack>
  );
}

/**
 * What Jarl said right after a message; the conversation carries it too. `later` says where a
 * reply that is still coming appears, for a box that does not follow it itself.
 */
const SaidNow = ({ reply, later }: { reply: R | null; later?: ReactNode }) => (
  <div role="status" className="empty:hidden">
    {reply && (
      <p className="rounded-md bg-sunken p-3 text-sm [overflow-wrap:anywhere] whitespace-pre-wrap">
        {reply.done === false
          ? (later ?? "Jarl has your message and is still working on it. The reply appears here.")
          : String(reply.reply || "Jarl has your message.")}
      </p>
    )}
  </div>
);

const JobStatus = ({ job }: { job: R }) => {
  const { state } = useHeimdall();
  const s = jobStatus(
    job.status,
    gatesOf(job, state?.sindri?.executions ?? []),
  );
  return (
    <StatusPill
      app="heimdall"
      value={s.value}
      label={s.label}
      size="sm"
      tooltip={false}
    />
  );
};

const STEP: Record<FlowStep["state"], { value: string; label: string }> = {
  done: { value: "completed", label: "Done" },
  current: { value: "running", label: "In progress" },
  waiting: { value: "needs_attention", label: "Needs you" },
  failed: { value: "failed", label: "Failed" },
  stopped: { value: "cancelled", label: "Stopped" },
  upcoming: { value: "not_started", label: "Not started" },
  unreached: { value: "not_started", label: "Not reached" },
};
const linkClass = "text-sm font-medium text-accent-fg hover:underline";

const Heading = ({ children }: { children: ReactNode }) => (
  <h3 className="text-sm font-semibold text-fg">{children}</h3>
);

/** Spec → plan → run → delivery, each opening its record in the inspector. */
function Flow({ job }: { job: R }) {
  const { href, state } = useHeimdall();
  const delivery = jobStatus(
    "delivered",
    gatesOf(job, state?.sindri?.executions ?? []),
  );
  return (
    <ol
      aria-label="Job flow"
      className="grid overflow-hidden rounded-md border border-line max-sm:divide-y sm:grid-cols-4 sm:divide-x divide-line"
    >
      {flowSteps(job).map((s) => (
        <li
          key={s.id}
          aria-current={
            s.state === "current" || s.state === "waiting" ? "step" : undefined
          }
          className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 sm:flex-col sm:items-start"
        >
          <span className="text-sm font-medium max-sm:w-16">{s.label}</span>
          {s.state === "upcoming" || s.state === "unreached" ? (
            <span className="text-xs text-muted">{STEP[s.state].label}</span>
          ) : (
            <StatusPill
              app="heimdall"
              {...(s.id === "delivery" ? delivery : STEP[s.state])}
              size="sm"
              tooltip={false}
            />
          )}
          {s.text && <span className="text-xs text-muted">{s.text}</span>}
          {s.inspect && (
            <Link
              href={href("jarl", { job: job.id, inspect: s.inspect })}
              className={linkClass + " max-sm:ml-auto"}
            >
              Open {s.label.toLowerCase()}
            </Link>
          )}
          {s.id === "delivery" && s.state === "done" && (
            <Link
              href={href("quality-approvals", { project: job.projectId })}
              className={linkClass}
            >
              Gate results
            </Link>
          )}
        </li>
      ))}
    </ol>
  );
}

/** Jarl's reply to an answer; one still coming appears in the job's conversation. */
function AnswerReply({ reply, job }: { reply: R | null; job: R }) {
  const { href } = useHeimdall();
  return (
    <SaidNow
      reply={reply}
      later={
        <>
          Jarl has your answer and is still working on it. The reply appears
          in{" "}
          <Link href={href("jarl", { job: job.id })} className={linkClass}>
            {job.id}'s conversation
          </Link>
          .
        </>
      }
    />
  );
}

/** One thing a job waits on: answered here, or a link to where it is decided. */
function NeedItem({
  need,
  job,
  onReply,
}: {
  need: R;
  job: R;
  /** Keeps the reply where it outlives the need; without it the reply shows below the answer. */
  onReply?: (reply: R) => void;
}) {
  const { state, href } = useHeimdall();
  const [said, setSaid] = useState<R | null>(null);
  const listedAs =
    (state?.sindri?.jarlJobs ?? [])
      .find((j: R) => j.id === job.id)
      ?.needs.find((n: R) => n.id === need.id)?.listedAs ?? null;
  const target = needTarget(need, job, listedAs);
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-md border border-line p-4">
      <p className="text-sm [overflow-wrap:anywhere] whitespace-pre-wrap">
        {String(need.text)}
      </p>
      {need.recommendation && (
        <p className="rounded-md bg-sunken p-3 text-sm break-words whitespace-pre-wrap">
          <strong>Jarl recommends:</strong> {String(need.recommendation)}
        </p>
      )}
      {need.answerIn === "chat" ? (
        <>
          <MessageBox
            label="Your answer"
            send="Send answer"
            fill={need.recommendation}
            build={(text) => needAnswer(text, need, job)}
            // A Sindri older than need IDs: the bare answer, when it can only mean one question.
            fallback={(failure, sent) =>
              failure.code !== "need_id_unsupported"
                ? null
                : answerFallback(job) === "resend"
                  ? { body: { message: sent.message, jobId: sent.jobId } }
                  : {
                      message: `This version of Sindri cannot tell which of ${job.id}'s questions an answer is for. Answer in the job's conversation and say which question you mean.`,
                    }
            }
            onReply={onReply ?? setSaid}
          />
          {!onReply && <AnswerReply reply={said} job={job} />}
        </>
      ) : (
        <p>
          <Link
            href={
              target.inspect
                ? href("jarl", { job: job.id, inspect: target.inspect })
                : (target.href ?? href(target.page!))
            }
            className={linkClass}
          >
            {target.label}
          </Link>
        </p>
      )}
    </div>
  );
}

const ROLE: Record<string, string> = { user: "You", jarl: "Jarl" };
const SOURCES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  heimdall: "Heimdall",
};

/** The newest `LOG_SHOWN` rows, and a button for the rest. */
function useNewest(rows: R[], key: string): [R[], ReactNode] {
  const [all, setAll] = useState(false);
  useEffect(() => setAll(false), [key]);
  const hidden = all ? 0 : Math.max(0, rows.length - LOG_SHOWN);
  return [
    rows.slice(hidden),
    hidden > 0 && (
      <div>
        <Button size="sm" variant="ghost" onClick={() => setAll(true)}>
          {`Show ${hidden} earlier`}
        </Button>
      </div>
    ),
  ];
}

function Conversation({ job, messages }: { job: R; messages: R[] }) {
  const [shown, earlier] = useNewest(messages, job.id);
  const [said, setSaid] = useState<R | null>(null);
  // The conversation has caught up with the reply.
  const last = messages.at(-1);
  useEffect(() => {
    if (said && last?.role === "jarl" && last.seq > (said.messageSeq ?? 0))
      setSaid(null);
  }, [said, last?.seq]);
  return (
    <Stack gap={3}>
      <Heading>Conversation</Heading>
      {earlier}
      <div role="log" aria-label="Conversation with Jarl">
        {shown.length ? (
          <ol className="flex flex-col gap-3">
            {shown.map((m) => (
              <li
                key={m.seq}
                className={
                  "flex min-w-0 flex-col gap-1 border-l-2 pl-3 " +
                  (m.role === "jarl" ? "border-accent" : "border-line-strong")
                }
              >
                <p className="text-xs text-muted">
                  <span className="font-medium text-fg">
                    {ROLE[m.role] ?? String(m.role)}
                  </span>
                  {m.source &&
                    ` in ${Object.hasOwn(SOURCES, m.source) ? SOURCES[m.source] : m.source}`}
                  {" · "}
                  <Timestamp value={String(m.createdAt)} />
                </p>
                <p className="text-sm [overflow-wrap:anywhere] whitespace-pre-wrap">
                  {String(m.text)}
                </p>
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-sm text-muted">No messages on this job.</p>
        )}
      </div>
      <SaidNow reply={said} />
      <MessageBox
        label={`Message Jarl about ${job.id}`}
        hint="Ask how it is going, answer a question or change your mind. Press ⌘↩ or Ctrl+↩ to send."
        send="Send"
        build={(message) => ({ message: message.trim(), jobId: job.id })}
        onReply={setSaid}
      />
    </Stack>
  );
}

function Decisions({ job, events }: { job: R; events: R[] }) {
  const [shown, earlier] = useNewest(events, job.id);
  return (
    <Stack gap={3}>
      <Heading>What Jarl did and why</Heading>
      {shown.length ? (
        <Timeline
          items={[...shown].reverse().map((e) => ({
            id: String(e.seq),
            time: String(e.createdAt),
            title: (
              <span className="[overflow-wrap:anywhere]">{String(e.text)}</span>
            ),
            body: e.reason ? (
              <span className="[overflow-wrap:anywhere] whitespace-pre-wrap">
                {String(e.reason)}
              </span>
            ) : undefined,
            icon:
              e.actor === "user"
                ? "unlock"
                : e.confidence != null
                  ? "check"
                  : "arrowRight",
            meta: (
              <span className="text-xs text-muted">
                {actorName(e.actor)}
                {e.confidence != null &&
                  ` · confidence ${confidenceLabel(e.confidence)}`}
              </span>
            ),
          }))}
        />
      ) : (
        <p className="text-sm text-muted">Nothing yet.</p>
      )}
      {earlier}
    </Stack>
  );
}

function JobView({ listed, id }: { listed: R | null; id: string }) {
  const { session, propose, scope } = useHeimdall();
  const { data, error } = useLive(
    "details/jarl/jobs/" + encodeURIComponent(id),
  );
  const job: R | null = data?.job ?? listed;
  // A link to a job (from Claude Code or Codex) names no project: show it under its own, so the
  // header, the grant and New job are that project's. One left out of every list stays as it is.
  const elsewhere =
    !!job &&
    !scope.includes(job) &&
    scope.sindriProjects.some((p) => p.id === job.projectId);
  useEffect(() => {
    if (elsewhere)
      setParams({ project: String(job!.projectId) }, { replace: true });
  }, [elsewhere]);
  if (!job)
    return error ? (
      <Callout
        tone="danger"
        title={`${id} could not be opened`}
        action={
          <Button size="sm" onClick={() => setParams({ job: null })}>
            Back to all jobs
          </Button>
        }
      >
        {error.message}
      </Callout>
    ) : (
      <SkeletonCard lines={6} />
    );
  const needs: R[] = job.needs ?? [];
  return (
    <Card
      title={
        <span className="[overflow-wrap:anywhere]">{String(job.title)}</span>
      }
      description={`${job.id} · ${job.projectName ?? job.projectId}`}
      actions={
        <Cluster gap={3}>
          <JobStatus job={job} />
          {isOpen(job) && (
            <Button
              size="sm"
              variant="danger"
              disabledReason={jarlBlock(session) || undefined}
              onClick={() => propose("jarl.stop", job.id)}
            >
              Stop job
            </Button>
          )}
        </Cluster>
      }
    >
      <Stack gap={6} role="group" aria-label={`Job ${job.id}`}>
        {error && (
          <Callout tone="warning" title="This job could not be refreshed">
            {error.message} What you see may be out of date.
          </Callout>
        )}
        {needs.length > 0 && (
          <Stack gap={3}>
            <Heading>{`Needs you (${needs.length})`}</Heading>
            {needs.map((n) => (
              <NeedItem key={n.id} need={n} job={job} />
            ))}
          </Stack>
        )}
        <Stack gap={3}>
          {job.summary && (
            <p className="text-sm break-words whitespace-pre-wrap">
              {String(job.summary)}
            </p>
          )}
          <Flow job={job} />
          <p className="text-xs text-muted">
            Started <Timestamp value={String(job.createdAt)} />
            {" · "}
            {job.finishedAt ? "finished " : "updated "}
            <Timestamp value={String(job.finishedAt ?? job.updatedAt)} />
          </p>
          <Disclosure title="Your request">
            <p className="text-sm break-words whitespace-pre-wrap">
              {String(job.request)}
            </p>
          </Disclosure>
        </Stack>
        {data ? (
          <>
            <Conversation key={id} job={job} messages={data.messages ?? []} />
            <Decisions job={job} events={data.events ?? []} />
          </>
        ) : (
          !error && <SkeletonCard lines={4} />
        )}
      </Stack>
    </Card>
  );
}

/** Beside the list while no job is open: every open need, so it can be settled right there. */
function AllNeeds({ jobs }: { jobs: R[] }) {
  const { href } = useHeimdall();
  // An answered need goes away with the next read; Jarl's reply stays here under its job.
  const [replies, setReplies] = useState<Record<string, R>>({});
  const waiting = jobs.filter(
    (j) => j.needs?.length || Object.hasOwn(replies, j.id),
  );
  if (!waiting.length)
    return (
      <Card title="Needs you">
        <EmptyState
          compact
          title="Nothing needs you"
          body="Select a job to follow its steps, Jarl's reasons and the conversation."
        />
      </Card>
    );
  return (
    <Card
      title="Needs you"
      count={waiting.reduce((n, j) => n + (j.needs?.length ?? 0), 0)}
    >
      <Stack gap={5}>
        {waiting.map((j) => (
          <Stack
            key={j.id}
            gap={2}
            role="group"
            aria-label={`Needs you for ${j.id}`}
          >
            <p className="text-sm">
              <Link href={href("jarl", { job: j.id })} className={linkClass}>
                {String(j.title)}
              </Link>{" "}
              <span className="text-muted">{j.id}</span>
            </p>
            {(j.needs ?? []).map((n: R) => (
              <NeedItem
                key={n.id}
                need={n}
                job={j}
                onReply={(r) => setReplies((old) => ({ ...old, [j.id]: r }))}
              />
            ))}
            <AnswerReply reply={replies[j.id] ?? null} job={j} />
          </Stack>
        ))}
      </Stack>
    </Card>
  );
}

function JobList({
  jobs,
  cut,
  loaded,
  error,
  selected,
}: {
  jobs: R[];
  /** Older finished jobs may be left out; every open one is listed. */
  cut: boolean;
  loaded: boolean;
  error: string;
  selected: string;
}) {
  const { href } = useHeimdall();
  const [limit, setLimit] = useState(JOBS_SHOWN);
  return (
    <Card title="Jobs" count={loaded ? jobs.length : undefined} flush>
      {!loaded && !error ? (
        <div className="p-4">
          <SkeletonCard lines={5} />
        </div>
      ) : jobs.length ? (
        <>
          <RecordList label="Jobs">
            {jobs.slice(0, limit).map((j) => (
              <RecordRow
                key={j.id}
                selected={j.id === selected}
                href={href("jarl", { job: j.id })}
                title={String(j.title)}
                meta={
                  <>
                    {j.id} · <Timestamp value={String(j.updatedAt)} /> ·{" "}
                    {j.needs?.[0]?.text || j.summary || phaseLabel(j.phase)}
                  </>
                }
                status={<JobStatus job={j} />}
              />
            ))}
          </RecordList>
          {jobs.length > limit && (
            <div className="border-t border-line p-3">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setLimit((n) => n + JOBS_SHOWN)}
              >
                Show more jobs
              </Button>
            </div>
          )}
          {cut && jobs.length <= limit && (
            <p className="border-t border-line px-4 py-3 text-xs text-muted">
              {`Every open job and the ${RECENT_JOBS} most recent are listed. Older finished jobs are left out.`}
            </p>
          )}
        </>
      ) : (
        <EmptyState
          compact
          className="m-4"
          title={loaded ? "No jobs yet" : "Jobs could not be loaded"}
          body={
            loaded
              ? "Describe what you want above, or tell Jarl from Claude Code or Codex."
              : "This page tries again with the next update."
          }
        />
      )}
    </Card>
  );
}

/** Starts a job. Jarl may ask back instead, so its answer shows here until a job exists. */
function Composer({
  projects,
  grants,
  fixed,
}: {
  projects: R[];
  grants: R[];
  /** A project is selected, so there is nothing to choose. */
  fixed: boolean;
}) {
  const { scope, href } = useHeimdall();
  const [choice, setChoice] = useState("");
  const [said, setSaid] = useState<R | null>(null);
  const project =
    projects.find((p) => p.id === choice) ??
    (projects.length === 1 ? projects[0] : undefined);
  // A reply can come after the operator moved on: it opens the job only where it was asked for.
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );
  const filterNow = useRef(scope.filter);
  filterNow.current = scope.filter;
  const sentFor = useRef(scope.filter);
  const openJob = (id: string) => {
    if (!alive.current) return;
    if (sentFor.current !== filterNow.current)
      return setSaid({ done: true, reply: `Jarl started ${id}.` });
    setSaid(null);
    navigate(href("jarl", { job: id }));
  };
  // Jarl answers within seconds as a rule; a later answer is picked up from its updates.
  const late = said?.done === false ? Number(said.messageSeq) : 0;
  const { data } = useLive(
    late ? `details/jarl/updates?after=${late - 1}` : null,
  );
  useEffect(() => {
    const found = late ? replyAfter(data, late) : null;
    if (!found) return;
    if ("jobId" in found) openJob(found.jobId);
    else setSaid({ done: true, reply: found.text });
  }, [data, late]);
  useEffect(() => setSaid(null), [scope.filter]);
  const granted = grantOn(
    grants.find((g) => g.projectId === project?.id)?.grant,
  );
  return (
    <Card
      title="New job"
      description={
        project
          ? granted
            ? `Jarl may approve this job's spec and plan in ${project.name}. It asks you about the rest.`
            : `Jarl drafts and plans in ${project.name}, and waits for you at each approval.`
          : undefined
      }
    >
      <Stack gap={4}>
        {!(fixed && projects.length === 1) && projects.length > 0 && (
          <Field label="Project for the new job" className="sm:max-w-sm">
            <Select
              value={project?.id ?? ""}
              onValueChange={setChoice}
              // Select shows no placeholder for an empty value, so the prompt is an option.
              options={[
                { value: "", label: "Choose a project", disabled: true },
                ...projects.map((p) => ({
                  value: p.id,
                  label: p.name ?? p.id,
                })),
              ]}
            />
          </Field>
        )}
        <MessageBox
          label="What should Jarl do?"
          placeholder="For example: limit how often an account can export invoices"
          rows={3}
          send="Start job"
          why={
            !projects.length
              ? "Connect a project to Sindri on New work first."
              : project
                ? ""
                : "Choose a project first."
          }
          build={(message) => ({
            message: message.trim(),
            projectId: project?.id,
          })}
          onSend={() => (sentFor.current = scope.filter)}
          onReply={(r) => (r.job?.id ? openJob(r.job.id) : setSaid(r))}
        />
        <SaidNow reply={said} />
      </Stack>
    </Card>
  );
}

const MAY = [
  "Answer a spec question when the steward is confident",
  "Approve its own jobs' specs and plans when the steward recommends it",
  "Retry a failed task once",
];
const ASKS = [
  "Anything the steward would hold or is unsure about",
  "Agent permission requests and bigger budgets",
  "Text flagged for suspicious instructions",
  "A second failure, and skipping, replanning or aborting a task",
];
const Rules = ({ title, rules }: { title: string; rules: string[] }) => (
  <Stack gap={2} className="min-w-0">
    <Heading>{title}</Heading>
    <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
      {rules.map((r) => (
        <li key={r}>{r}</li>
      ))}
    </ul>
  </Stack>
);

const GrantStatus = ({ grant }: { grant: R | null }) => {
  return grantOn(grant) ? (
    <StatusPill
      app="heimdall"
      value="active"
      label="On"
      size="sm"
      tooltip={false}
    />
  ) : (
    <Badge>Off</Badge>
  );
};

/** Turn on needs the pairing; revoking needs only the unlock, so it is always at hand. */
function GrantActions({ row }: { row: R }) {
  const { session, propose } = useHeimdall();
  const on = grantOn(row.grant);
  const grantWhy = actionBlock("jarl.grant", undefined, session);
  return on ? (
    <Button
      size="sm"
      variant="danger"
      aria-label={`Revoke for ${row.projectName}`}
      disabledReason={jarlBlock(session) || undefined}
      onClick={() => propose("jarl.revoke", row.projectId)}
    >
      Revoke
    </Button>
  ) : (
    <Button
      size="sm"
      aria-label={`Turn on for ${row.projectName}`}
      disabledReason={grantWhy || undefined}
      onClick={() => propose("jarl.grant", row.projectId)}
    >
      Turn on
    </Button>
  );
}

const usage = (used: unknown, most: unknown) => `${used ?? "—"} of ${most ?? "—"}`;

function Grants({
  rows,
  loaded,
  error,
}: {
  rows: R[];
  loaded: boolean;
  error: string;
}) {
  const { session } = useHeimdall();
  const one = rows.length === 1 ? rows[0]! : null;
  const on = !!one && grantOn(one.grant);
  const columns: Column<R>[] = [
    {
      key: "project",
      header: "Project",
      primary: true,
      cell: (g) => String(g.projectName),
    },
    {
      key: "power",
      header: "Approval power",
      cell: (g) => <GrantStatus grant={g.grant} />,
    },
    {
      key: "expires",
      header: "Expires",
      cell: (g) =>
        grantOn(g.grant) ? (
          <Timestamp value={String(g.grant.expiresAt)} />
        ) : (
          "—"
        ),
    },
    {
      key: "by",
      header: "Granted by",
      cell: (g) =>
        grantOn(g.grant) ? actorName(g.grant.grantedBy) : "—",
    },
    {
      key: "open",
      header: "Open jobs",
      align: "right",
      cell: (g) => usage(g.openJobs, g.limits?.maxOpenJobs),
    },
    {
      key: "today",
      header: "Started today",
      align: "right",
      cell: (g) => usage(g.jobsToday, g.limits?.maxJobsPerDay),
    },
    {
      key: "actions",
      header: "Actions",
      label: "Actions",
      align: "right",
      cell: (g) => <GrantActions row={g} />,
    },
  ];
  return (
    <Card
      title="Jarl's approval power"
      description={
        one
          ? `For ${one.projectName} only.`
          : "Set for each project on its own."
      }
      actions={one && <GrantStatus grant={one.grant} />}
    >
      <Stack gap={5}>
        {/* Read-only sessions have the callout at the top of the page. */}
        {session.operator && !session.pairedSindri && (
          <AccessCallout pairing>
            Pair Sindri's approval session to turn this on. Revoking works
            without it.
          </AccessCallout>
        )}
        <div className="grid gap-5 md:grid-cols-2">
          <Rules title="With it, Jarl may" rules={MAY} />
          <Rules title="Jarl always asks you about" rules={ASKS} />
        </div>
        <p className="text-sm text-muted">
          Without it, Jarl still drafts and plans, waits for you at each
          question and approval, and starts a plan once you approve it. It
          never applies changes to your checkout.
        </p>
        {error && (
          <Callout tone="danger" title="Approval power could not be read">
            {error}
          </Callout>
        )}
        {!loaded ? (
          !error && <SkeletonCard lines={3} />
        ) : one ? (
          <>
            <KeyValue
              columns={2}
              items={[
                ...(on
                  ? [
                      {
                        label: "Expires",
                        value: (
                          <Timestamp value={String(one.grant.expiresAt)} />
                        ),
                      },
                      {
                        label: "Granted",
                        value: (
                          <>
                            by {actorName(one.grant.grantedBy)},{" "}
                            <Timestamp value={String(one.grant.createdAt)} />
                          </>
                        ),
                      },
                    ]
                  : []),
                {
                  label: "Open jobs",
                  value: usage(one.openJobs, one.limits?.maxOpenJobs),
                },
                {
                  label: "Started today",
                  value: usage(one.jobsToday, one.limits?.maxJobsPerDay),
                },
              ]}
            />
            <Cluster gap={3}>
              <GrantActions row={one} />
              <Reasons
                reasons={
                  on
                    ? [
                        "Revoking applies before Jarl's next approval. A run that has started continues until you stop its job.",
                      ]
                    : ownReasons(actionBlock("jarl.grant", undefined, session))
                }
              />
            </Cluster>
          </>
        ) : (
          <DataTable
            caption="Jarl's approval power by project"
            columns={columns}
            rows={rows}
            rowKey={(g) => String(g.projectId)}
            layout="stack"
            empty={
              <EmptyState
                compact
                title="No project to set this for"
                body="Connect a project to Sindri on New work first."
              />
            }
          />
        )}
      </Stack>
    </Card>
  );
}

/** Top-bar page: Jarl's jobs for the selected project, or for every project. */
export function JarlPage() {
  const { scope, projectName } = useHeimdall();
  const selected = useRoute().params.get("job") ?? "";
  const projectIds = stewardProjects(scope.filter, scope.sindriProjects);
  const query = jobsQuery(projectIds);
  const open = useLive(query.open);
  const recent = useLive(query.recent);
  const merged = mergeJobs(open.data, recent.data);
  const list = {
    data: merged,
    error: open.error ?? recent.error,
    at: open.at ?? recent.at,
    refresh: () => {
      open.refresh();
      recent.refresh();
    },
  };
  const grants = useLive("details/jarl/grants");
  const projects = scope.sindriProjects.filter((p) => scope.sindriIds.has(p.id));
  const jobs = shownJobs(list.data?.jobs ?? [], scope.includes);
  const grantRows: R[] = (grants.data?.grants ?? []).filter((g: R) =>
    scope.sindriIds.has(g.projectId),
  );
  const outdated = [list.error, grants.error].some(
    (e) => e?.code === "jarl_unavailable",
  );
  const header = (
    <PageHeader
      title="Jarl"
      description={
        <>
          Tell Jarl what you want. It drafts, plans and runs the work, and asks
          you when it needs an answer.
        </>
      }
      learnMore={<LearnMore screen="jarl" />}
      scope={{ project: projectName }}
      meta={list.at && <Timestamp value={list.at} prefix="Updated" />}
      actions={
        !outdated && (
          <Button
            onClick={() => {
              list.refresh();
              grants.refresh();
            }}
          >
            Refresh jobs
          </Button>
        )
      }
    />
  );
  if (outdated)
    return (
      <Page>
        {header}
        <EmptyState
          title="Update Viking Factory to use Jarl"
          body="The Sindri that Heimdall is connected to does not include Jarl yet. Everything else here works as before."
        />
      </Page>
    );
  return (
    <Page>
      {header}
      <AccessCallout />
      {list.error && (
        <Callout tone="danger" title="Jarl's jobs could not be read">
          {list.error.message}
        </Callout>
      )}
      {/* Text written for one project is not sent to the next one. */}
      <Composer
        key={scope.filter}
        projects={projects}
        grants={grantRows}
        fixed={scope.filter !== "all"}
      />
      <SplitView
        list={
          <JobList
            jobs={jobs}
            cut={!!merged?.cut}
            loaded={!!list.data}
            error={list.error?.message ?? ""}
            selected={selected}
          />
        }
        showDetail={!!selected}
        onBack={selected ? () => setParams({ job: null }) : undefined}
        backLabel="Back to all jobs"
        detail={
          selected ? (
            <JobView
              key={selected}
              id={selected}
              listed={jobs.find((j) => j.id === selected) ?? null}
            />
          ) : list.data ? (
            <AllNeeds jobs={jobs} />
          ) : null
        }
      />
      <Grants
        rows={grantRows}
        loaded={!!grants.data}
        error={grants.error?.message ?? ""}
      />
    </Page>
  );
}
