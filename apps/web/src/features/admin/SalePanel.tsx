import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdminSaleUpsert, BookingMode, QueueMetrics, SaleConfig } from "@gather/contracts";
import { api, ApiError } from "../../lib/api.js";
import { isoToLocalInput, localInputToIso } from "../../lib/format.js";
import { Button, Field, Input } from "../../components/ui/ui.js";

const selectClass = "min-h-11 w-full rounded-lg border border-line bg-surface px-3 text-base";

function errorMessage(err: unknown): string {
  return err instanceof ApiError ? err.message : "Could not save the sale.";
}

function MetricsGrid({ metrics }: { metrics: QueueMetrics }) {
  const rows: Array<[string, string]> = [
    ["Sale status", metrics.saleStatus ?? "None"],
    ["Inventory", `${metrics.availableSeats} of ${metrics.capacity} seats available`],
    ["Admitted requests pending", String(metrics.requests.pending)],
    ["Processing", String(metrics.requests.processing)],
    ["Retry pending", String(metrics.requests.retryPending)],
    ["Confirmed", String(metrics.requests.confirmed)],
    ["Rejected", String(metrics.requests.rejected)],
    [
      "Oldest unresolved",
      metrics.oldestUnresolvedSeconds === null ? "—" : `${metrics.oldestUnresolvedSeconds}s`,
    ],
    ["Retries (unresolved)", String(metrics.retries)],
    ["Expired leases", String(metrics.expiredLeases)],
    ["Admissions last minute", String(metrics.admissionsLastMinute)],
    ["Completions last minute", String(metrics.completionsLastMinute)],
    ["Outbox backlog", String(metrics.outboxBacklog)],
    [
      "Sold-out cutoff",
      metrics.soldOutCutoff
        ? `sequence ${metrics.soldOutCutoff.sequenceNumber} (inventory v${metrics.soldOutCutoff.version})`
        : "—",
    ],
    ["Booking worker", metrics.workerHealthy ? "Healthy" : "Not reporting"],
  ];
  return (
    <div className="mt-4">
      <h3 className="font-semibold text-ink">Queue metrics</h3>
      <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-3">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt className="text-muted">{label}</dt>
            <dd className="font-medium text-ink">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2 text-xs text-muted">
        Counts cover admitted PostgreSQL execution requests. Waiting-room depth held in the Durable Object is
        not shown here.
      </p>
    </div>
  );
}

export function SalePanel({ eventId }: { eventId: string }) {
  const queryClient = useQueryClient();
  const saleQuery = useQuery({
    queryKey: ["sale", eventId],
    queryFn: async () => {
      try {
        return await api.getAdminSale(eventId);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
  });
  const metricsQuery = useQuery({
    queryKey: ["queue-metrics", eventId],
    queryFn: () => api.queueMetrics(eventId),
    enabled: Boolean(saleQuery.data),
    refetchInterval: 15_000,
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["sale", eventId] });
    void queryClient.invalidateQueries({ queryKey: ["queue-metrics", eventId] });
  };
  const saveMutation = useMutation({
    mutationFn: (input: AdminSaleUpsert) => api.updateAdminSale(eventId, input),
    onSuccess: invalidate,
  });
  const openMutation = useMutation({
    mutationFn: (saleGeneration: string) => api.openSale(eventId, saleGeneration),
    onSuccess: invalidate,
  });
  const closeMutation = useMutation({
    mutationFn: (saleGeneration: string) => api.closeSale(eventId, saleGeneration),
    onSuccess: invalidate,
  });
  const pauseMutation = useMutation({
    mutationFn: (input: { sale: SaleConfig; transitionId?: string | undefined }) =>
      api.beginSaleTransition(eventId, {
        saleGeneration: input.sale.saleGeneration,
        transitionId: input.transitionId ?? crypto.randomUUID(),
        // The successor draft keeps this sale's configuration under a new
        // generation; the coordinator creates it only after the drain fence.
        nextSale: {
          saleGeneration: crypto.randomUUID(),
          bookingMode: input.sale.bookingMode,
          queuePolicy: input.sale.queuePolicy,
          waitingRoomOpensAt: input.sale.waitingRoomOpensAt,
          saleOpensAt: input.sale.saleOpensAt,
          saleClosesAt: input.sale.saleClosesAt,
          maxTicketsPerUser: input.sale.maxTicketsPerUser,
          admissionBatchSize: input.sale.admissionBatchSize,
        },
      }),
    // A 409 TRANSITION_NOT_DRAINED still changes server state (the sale is
    // now PAUSED and draining), so always refetch.
    onSettled: invalidate,
  });

  if (saleQuery.isLoading) return <p className="text-muted">Loading sale configuration…</p>;
  if (saleQuery.error)
    return (
      <p role="alert" className="text-sm font-medium text-danger">
        Could not load sale configuration.
      </p>
    );
  const sale: SaleConfig | null = saleQuery.data ?? null;
  // Remount the form when the server configuration changes underneath us.
  return (
    <SaleForm
      key={`${sale?.saleGeneration ?? "new"}:${sale?.saleStatus ?? "none"}`}
      eventId={eventId}
      sale={sale}
      metrics={metricsQuery.data ?? null}
      busy={
        saveMutation.isPending || openMutation.isPending || closeMutation.isPending || pauseMutation.isPending
      }
      error={
        [saveMutation.error, openMutation.error, closeMutation.error, pauseMutation.error]
          .filter(Boolean)
          .map(errorMessage)[0]
      }
      onSave={(input) => saveMutation.mutate(input)}
      onOpen={() => sale && openMutation.mutate(sale.saleGeneration)}
      onClose={() => sale && closeMutation.mutate(sale.saleGeneration)}
      onPause={(transitionId) => sale && pauseMutation.mutate({ sale, transitionId })}
    />
  );
}

interface SaleFormProps {
  eventId: string;
  sale: SaleConfig | null;
  metrics: QueueMetrics | null;
  busy: boolean;
  error?: string | undefined;
  onSave: (input: AdminSaleUpsert) => void;
  onOpen: () => void;
  onClose: () => void;
  onPause: (transitionId: string | undefined) => void;
}

function SaleForm({ sale, metrics, busy, error, onSave, onOpen, onClose, onPause }: SaleFormProps) {
  const editable = !sale || sale.saleStatus === "DRAFT";
  const [bookingMode, setBookingMode] = useState<BookingMode>(sale?.bookingMode ?? "QUEUED");
  const [waitingRoomOpensAt, setWaitingRoomOpensAt] = useState(
    sale?.waitingRoomOpensAt ? isoToLocalInput(sale.waitingRoomOpensAt) : "",
  );
  const [saleOpensAt, setSaleOpensAt] = useState(sale?.saleOpensAt ? isoToLocalInput(sale.saleOpensAt) : "");
  const [saleClosesAt, setSaleClosesAt] = useState(
    sale?.saleClosesAt ? isoToLocalInput(sale.saleClosesAt) : "",
  );
  const [maxTicketsPerUser, setMaxTicketsPerUser] = useState(sale?.maxTicketsPerUser ?? 4);
  const [admissionBatchSize, setAdmissionBatchSize] = useState(sale?.admissionBatchSize ?? 5);

  const save = () => {
    onSave({
      ...(sale ? { saleGeneration: sale.saleGeneration } : {}),
      bookingMode,
      queuePolicy: "FIFO",
      waitingRoomOpensAt: waitingRoomOpensAt ? localInputToIso(waitingRoomOpensAt) : null,
      saleOpensAt: saleOpensAt ? localInputToIso(saleOpensAt) : null,
      saleClosesAt: saleClosesAt ? localInputToIso(saleClosesAt) : null,
      maxTicketsPerUser,
      admissionBatchSize,
    });
  };

  return (
    <section aria-label="Sale configuration" className="mt-6 rounded-xl border border-line bg-surface p-5">
      <h2 className="font-serif text-2xl text-ink">Ticket sale</h2>
      <p className="mt-1 text-sm text-muted">
        {sale
          ? `Current sale is ${sale.saleStatus.replaceAll("_", " ")}. Only a draft sale can be reconfigured; an active sale must be closed or transitioned first.`
          : "No sale is configured. Direct booking applies until a queued sale is created and opened."}
      </p>
      {error ? (
        <p
          role="alert"
          className="mt-3 rounded-lg border border-danger/40 bg-danger/5 px-3 py-2 text-sm font-medium text-danger"
        >
          {error}
        </p>
      ) : null}
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <Field label="Booking mode" htmlFor="sale-mode">
          {(control) => (
            <select
              {...control}
              className={selectClass}
              disabled={!editable}
              value={bookingMode}
              onChange={(e) => setBookingMode(e.target.value as BookingMode)}
            >
              <option value="DIRECT">Direct booking</option>
              <option value="QUEUED">Queued (waiting room)</option>
            </select>
          )}
        </Field>
        <Field
          label="Queue policy"
          htmlFor="sale-policy"
          description="Randomized pre-sale ordering is not enabled in this release."
        >
          {(control) => (
            <select {...control} className={selectClass} disabled value="FIFO">
              <option value="FIFO">Strict FIFO</option>
            </select>
          )}
        </Field>
        <Field label="Waiting room opens (IST, optional)" htmlFor="sale-wr-open">
          {(control) => (
            <Input
              {...control}
              type="datetime-local"
              disabled={!editable}
              value={waitingRoomOpensAt}
              onChange={(e) => setWaitingRoomOpensAt(e.target.value)}
            />
          )}
        </Field>
        <Field label="Sale opens (IST)" htmlFor="sale-open">
          {(control) => (
            <Input
              {...control}
              type="datetime-local"
              disabled={!editable}
              value={saleOpensAt}
              onChange={(e) => setSaleOpensAt(e.target.value)}
            />
          )}
        </Field>
        <Field label="Sale closes (IST)" htmlFor="sale-close">
          {(control) => (
            <Input
              {...control}
              type="datetime-local"
              disabled={!editable}
              value={saleClosesAt}
              onChange={(e) => setSaleClosesAt(e.target.value)}
            />
          )}
        </Field>
        <div className="grid grid-cols-2 gap-4">
          <Field label="Max tickets per user" htmlFor="sale-max">
            {(control) => (
              <Input
                {...control}
                type="number"
                min={1}
                disabled={!editable}
                value={maxTicketsPerUser}
                onChange={(e) => setMaxTicketsPerUser(Number(e.target.value))}
              />
            )}
          </Field>
          <Field label="Admission batch size" htmlFor="sale-batch">
            {(control) => (
              <Input
                {...control}
                type="number"
                min={1}
                max={100}
                disabled={!editable}
                value={admissionBatchSize}
                onChange={(e) => setAdmissionBatchSize(Number(e.target.value))}
              />
            )}
          </Field>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap gap-2">
        {editable ? (
          <Button type="button" onClick={save} disabled={busy}>
            {busy ? "Saving…" : sale ? "Save draft" : "Create sale"}
          </Button>
        ) : null}
        {sale?.saleStatus === "DRAFT" ? (
          <Button type="button" variant="outline" onClick={onOpen} disabled={busy}>
            Open sale
          </Button>
        ) : null}
        {sale && ["WAITING_ROOM_OPEN", "SALE_OPEN", "SOLD_OUT"].includes(sale.saleStatus) ? (
          <>
            <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
              Close sale
            </Button>
            {sale.bookingMode === "QUEUED" ? (
              <Button type="button" variant="outline" onClick={() => onPause(undefined)} disabled={busy}>
                Pause and drain for a new sale generation
              </Button>
            ) : null}
          </>
        ) : null}
        {sale?.saleStatus === "PAUSED" && sale.bookingMode === "QUEUED" ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => onPause(metrics?.transitionId ?? undefined)}
            disabled={busy}
          >
            Retry transition drain
          </Button>
        ) : null}
      </div>
      {sale && metrics ? <MetricsGrid metrics={metrics} /> : null}
    </section>
  );
}
