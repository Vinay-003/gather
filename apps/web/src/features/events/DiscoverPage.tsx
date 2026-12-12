import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Search, X } from "lucide-react";
import type { EventCategory, EventDto } from "@gather/contracts";
import { api } from "../../lib/api.js";
import { dateInputToIso } from "../../lib/format.js";
import { Button, ErrorState, Input, SkeletonCard } from "../../components/ui/ui.js";
import { CATEGORY_LABELS, EventCard } from "./EventCard.js";
import { BookingDialog } from "./BookingDialog.js";

const TABS: Array<{ label: string; value: EventCategory | null }> = [
  { label: "All", value: null },
  { label: "Music", value: "CONCERT" },
  { label: "Conference", value: "CONFERENCE" },
  { label: "Sports", value: "SPORTS" },
  { label: "Theatre", value: "THEATRE" },
  { label: "Other", value: "OTHER" },
];

export function DiscoverPage() {
  const [params, setParams] = useSearchParams();
  const [bookingEvent, setBookingEvent] = useState<EventDto | null>(null);

  const q = params.get("q") ?? "";
  const category = params.get("category") ?? "";
  const venue = params.get("venue") ?? "";
  const from = params.get("from") ?? "";
  const to = params.get("to") ?? "";
  const minPrice = params.get("minPrice") ?? "";
  const maxPrice = params.get("maxPrice") ?? "";
  const page = Number(params.get("page") ?? "1") || 1;
  const pageSize = 12;

  const [searchText, setSearchText] = useState(q);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestSetParams = useRef(setParams);
  const latestParams = useRef(params);
  useLayoutEffect(() => {
    latestSetParams.current = setParams;
    latestParams.current = params;
  }, [params, setParams]);
  useEffect(() => {
    if (searchTimer.current === null) setSearchText(q);
  }, [q]);
  useEffect(
    () => () => {
      if (searchTimer.current !== null) clearTimeout(searchTimer.current);
    },
    [],
  );

  const replaceParams = (next: URLSearchParams) => {
    // A second input event can arrive before React Router renders the first update.
    latestParams.current = next;
    latestSetParams.current(next, { replace: true });
  };

  const update = (patch: Record<string, string>) => {
    const next = new URLSearchParams(latestParams.current);
    for (const [key, value] of Object.entries(patch)) {
      if (!value || (key === "page" && value === "1")) next.delete(key);
      else next.set(key, value);
    }
    replaceParams(next);
  };

  const changeSearch = (value: string) => {
    setSearchText(value);
    if (searchTimer.current !== null) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => {
      searchTimer.current = null;
      update({ q: value, page: "1" });
    }, 300);
  };

  const queryParams = useMemo(
    () => ({
      page,
      pageSize,
      ...(q ? { q } : {}),
      ...(category ? { category } : {}),
      ...(venue ? { venue } : {}),
      ...(from ? { from: dateInputToIso(from) } : {}),
      ...(to ? { to: dateInputToIso(to, true) } : {}),
      ...(minPrice ? { minPrice } : {}),
      ...(maxPrice ? { maxPrice } : {}),
    }),
    [page, q, category, venue, from, to, minPrice, maxPrice],
  );

  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: ["events", queryParams],
    queryFn: () => api.searchEvents(queryParams),
  });

  const hasFilters = Boolean(q || category || venue || from || to || minPrice || maxPrice);
  const totalPages = data ? Math.max(1, Math.ceil(data.total / pageSize)) : 1;

  const clearAll = () => {
    if (searchTimer.current !== null) clearTimeout(searchTimer.current);
    searchTimer.current = null;
    setSearchText("");
    replaceParams(new URLSearchParams());
  };

  return (
    <main className="page-shell py-8">
      <section className="max-w-2xl">
        <h1 className="font-serif text-4xl leading-tight text-ink sm:text-5xl">
          Discover experiences worth showing up for
        </h1>
        <p className="mt-3 text-base text-muted">
          Concerts, conferences, matches and plays — upcoming events with honest seat counts, booked in
          seconds.
        </p>
        <div className="relative mt-6">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-muted"
            aria-hidden
          />
          <label htmlFor="event-search" className="sr-only">
            Search events by name or venue
          </label>
          <Input
            id="event-search"
            value={searchText}
            onChange={(e) => changeSearch(e.target.value)}
            placeholder="Search by event name or venue"
            className="pl-11"
          />
        </div>
      </section>

      <div className="mt-6 flex flex-wrap items-center gap-2" role="group" aria-label="Filter by category">
        {TABS.map((tab) => {
          const active = (tab.value ?? "") === category;
          return (
            <button
              key={tab.label}
              type="button"
              aria-pressed={active}
              onClick={() => update({ category: tab.value ?? "", page: "1" })}
              className={`min-h-11 rounded-full px-4 text-sm font-semibold ${
                active
                  ? "bg-accent text-accent-ink"
                  : "border border-line bg-surface text-ink hover:border-pine"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      <form
        className="mt-4 grid grid-cols-1 gap-3 rounded-xl border border-line bg-surface p-3 min-[400px]:grid-cols-2 sm:p-4 lg:grid-cols-5"
        onSubmit={(e) => e.preventDefault()}
        aria-label="More filters"
      >
        <div>
          <label htmlFor="filter-venue" className="text-sm font-semibold">
            Venue
          </label>
          <Input
            id="filter-venue"
            className="mt-1"
            value={venue}
            placeholder="Any venue"
            onChange={(e) => update({ venue: e.target.value, page: "1" })}
          />
        </div>
        <div>
          <label htmlFor="filter-from" className="text-sm font-semibold">
            From
          </label>
          <Input
            id="filter-from"
            type="date"
            className="mt-1"
            value={from}
            onChange={(e) => update({ from: e.target.value, page: "1" })}
          />
        </div>
        <div>
          <label htmlFor="filter-to" className="text-sm font-semibold">
            To
          </label>
          <Input
            id="filter-to"
            type="date"
            className="mt-1"
            value={to}
            onChange={(e) => update({ to: e.target.value, page: "1" })}
          />
        </div>
        <div>
          <label htmlFor="filter-min" className="text-sm font-semibold">
            Min price (₹)
          </label>
          <Input
            id="filter-min"
            inputMode="decimal"
            className="mt-1"
            value={minPrice}
            placeholder="0"
            onChange={(e) => update({ minPrice: e.target.value, page: "1" })}
          />
        </div>
        <div>
          <label htmlFor="filter-max" className="text-sm font-semibold">
            Max price (₹)
          </label>
          <Input
            id="filter-max"
            inputMode="decimal"
            className="mt-1"
            value={maxPrice}
            placeholder="Any"
            onChange={(e) => update({ maxPrice: e.target.value, page: "1" })}
          />
        </div>
        <div className="col-span-full flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted" aria-live="polite">
            {data ? `${data.total} upcoming ${data.total === 1 ? "event" : "events"}` : ""}
            {isFetching && !isLoading ? " · refreshing…" : ""}
          </p>
          {hasFilters ? (
            <Button variant="ghost" onClick={clearAll} className="inline-flex items-center gap-1">
              <X className="h-4 w-4" aria-hidden /> Clear all filters
            </Button>
          ) : null}
        </div>
      </form>

      <section aria-label="Events" className="mt-6">
        {isLoading ? (
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <SkeletonCard key={i} />
            ))}
          </div>
        ) : error ? (
          <ErrorState
            message={error instanceof Error ? error.message : "Could not load events."}
            onRetry={() => void refetch()}
          />
        ) : data && data.items.length === 0 ? (
          <div className="rounded-xl border border-line bg-surface p-10 text-center">
            {hasFilters ? (
              <>
                <p className="text-lg font-bold text-ink">No events match those filters</p>
                <p className="mt-1 text-sm text-muted">Try a wider date range or clear the filters.</p>
                <Button className="mt-4" onClick={clearAll}>
                  Clear all filters
                </Button>
              </>
            ) : (
              <>
                <p className="text-lg font-bold text-ink">No upcoming events yet</p>
                <p className="mt-1 text-sm text-muted">New events are added regularly — check back soon.</p>
              </>
            )}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
              {data?.items.map((event) => (
                <EventCard key={event.id} event={event} onBook={setBookingEvent} />
              ))}
            </div>
            {data && data.total > pageSize ? (
              <nav aria-label="Pagination" className="mt-8 flex flex-wrap items-center justify-center gap-3">
                <Button
                  variant="outline"
                  disabled={page <= 1}
                  onClick={() => update({ page: String(page - 1) })}
                >
                  Previous
                </Button>
                <span className="text-sm text-muted">
                  Page {page} of {totalPages}
                </span>
                <Button
                  variant="outline"
                  disabled={page >= totalPages}
                  onClick={() => update({ page: String(page + 1) })}
                >
                  Next
                </Button>
              </nav>
            ) : null}
          </>
        )}
      </section>

      <p className="sr-only">{CATEGORY_LABELS.CONCERT}</p>

      <BookingDialog
        event={data?.items.find(({ id }) => id === bookingEvent?.id) ?? bookingEvent}
        open={bookingEvent !== null}
        onClose={() => setBookingEvent(null)}
      />
    </main>
  );
}
