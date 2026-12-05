import { afterEach, describe, expect, test, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";

const { mockApiFetch } = vi.hoisted(() => ({ mockApiFetch: vi.fn() }));
vi.mock("../../client/lib/client", () => ({ apiFetch: mockApiFetch }));

import { DASHBOARD_SYSTEMS_QUERY_KEY, startDashboardLinkLookup } from "../../client/lib/dashboard";

const systemNamed = (id: number) => ({ id, name: `System ${id}`, hostname: "web.local" }) as never;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const newQueryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

describe("dashboard link lookup", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("an older load of the shared list never lands after the lookup", async () => {
    const queryClient = newQueryClient();
    const older = deferred<unknown>();
    const olderLoad = queryClient
      .fetchQuery({ queryKey: DASHBOARD_SYSTEMS_QUERY_KEY, queryFn: () => older.promise })
      .catch(() => undefined);
    mockApiFetch.mockResolvedValue({ systems: [systemNamed(2)] });

    const lookup = await startDashboardLinkLookup(queryClient).result;
    expect(lookup).toEqual({ status: "done", systems: [systemNamed(2)] });

    // The older request answers last, with the system the link no longer means.
    older.resolve([systemNamed(1)]);
    await olderLoad;
    expect(queryClient.getQueryData(DASHBOARD_SYSTEMS_QUERY_KEY)).toEqual([systemNamed(2)]);
  });

  test("keeps a load that began after the lookup and landed first", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);
    const queryClient = newQueryClient();
    const response = deferred<unknown>();
    mockApiFetch.mockReturnValue(response.promise);

    const { result } = startDashboardLinkLookup(queryClient);
    await vi.waitFor(() => expect(mockApiFetch).toHaveBeenCalled());
    vi.setSystemTime(2_000);
    queryClient.setQueryData(DASHBOARD_SYSTEMS_QUERY_KEY, [systemNamed(3)]);
    response.resolve({ systems: [systemNamed(2)] });

    expect(await result).toEqual({ status: "done", systems: [systemNamed(2)] });
    expect(queryClient.getQueryData(DASHBOARD_SYSTEMS_QUERY_KEY)).toEqual([systemNamed(3)]);
  });

  test("a lookup left while pending reloads the shared list it cancelled", async () => {
    const queryClient = newQueryClient();
    // The dashboard's own query, loading the list when the link is opened.
    const sharedLoads: Array<ReturnType<typeof deferred<unknown>>> = [];
    const observer = new QueryObserver(queryClient, {
      queryKey: DASHBOARD_SYSTEMS_QUERY_KEY,
      queryFn: () => {
        const load = deferred<unknown>();
        sharedLoads.push(load);
        return load.promise;
      },
    });
    const unsubscribe = observer.subscribe(() => {});
    expect(sharedLoads).toHaveLength(1);
    const response = deferred<unknown>();
    mockApiFetch.mockReturnValue(response.promise);

    const lookup = startDashboardLinkLookup(queryClient);
    await vi.waitFor(() => expect(mockApiFetch).toHaveBeenCalled());
    // The user leaves the link before its lookup answers.
    lookup.abandon();
    await vi.waitFor(() => expect(sharedLoads).toHaveLength(2));
    sharedLoads[1].resolve([systemNamed(1)]);
    response.resolve({ systems: [systemNamed(2)] });

    expect(await lookup.result).toBeNull();
    await vi.waitFor(() =>
      expect(queryClient.getQueryData(DASHBOARD_SYSTEMS_QUERY_KEY)).toEqual([systemNamed(1)]),
    );
    unsubscribe();
  });

  test("leaving a lookup that already ended reloads nothing", async () => {
    const queryClient = newQueryClient();
    mockApiFetch.mockResolvedValue({ systems: [systemNamed(2)] });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    const lookup = startDashboardLinkLookup(queryClient);
    await lookup.result;
    lookup.abandon();

    expect(invalidate).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(DASHBOARD_SYSTEMS_QUERY_KEY)).toEqual([systemNamed(2)]);
  });

  test("reports a failed request and reloads the shared list", async () => {
    const queryClient = newQueryClient();
    mockApiFetch.mockRejectedValue(new Error("503"));
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    expect(await startDashboardLinkLookup(queryClient).result).toEqual({ status: "failed" });
    expect(invalidate).toHaveBeenCalledTimes(1);
  });
});
