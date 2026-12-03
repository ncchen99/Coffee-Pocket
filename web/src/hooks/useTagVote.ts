import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { CafeDetail } from "@/types/cafe";
import * as api from "@/lib/api";

export function useUserVotesForCafe(cafeId: string | null) {
  return useQuery({
    queryKey: ["user-votes", cafeId],
    queryFn: () => api.fetchUserVotes(cafeId!),
    enabled: !!cafeId,
  });
}

/**
 * cafe detail 的 queryKey 是 ["cafe", slug | uuid],mutation 拿到的是 UUID。
 * 只失效「data.id === cafeId」的那一兩筆 detail(slug key 與 uuid key),
 * 而不是整個 ["cafe"] 前綴 —— 避免一次票把所有已快取的店家詳細都重抓。
 */
function invalidateCafeDetail(qc: QueryClient, cafeId: string) {
  qc.invalidateQueries({
    predicate: (q) => {
      if (q.queryKey[0] !== "cafe") return false;
      if (q.queryKey[1] === cafeId) return true;
      const data = q.state.data as CafeDetail | null | undefined;
      return data?.id === cafeId;
    },
  });
}

/** 樂觀更新:立即在 detail 快取上調整 vote_up / vote_down,UI 不需等網路。 */
function applyOptimisticVote(
  qc: QueryClient,
  cafeId: string,
  tagKey: string,
  prevVote: 1 | -1 | undefined,
  nextVote: 1 | -1 | undefined,
) {
  qc.setQueriesData<CafeDetail | null>(
    { predicate: (q) => q.queryKey[0] === "cafe" && (q.state.data as CafeDetail | null)?.id === cafeId },
    (old) => {
      if (!old?.tags_detail) return old;
      return {
        ...old,
        tags_detail: old.tags_detail.map((t) => {
          if (t.key !== tagKey) return t;
          let up = t.vote_up;
          let down = t.vote_down;
          if (prevVote === 1) up = Math.max(0, up - 1);
          if (prevVote === -1) down = Math.max(0, down - 1);
          if (nextVote === 1) up += 1;
          if (nextVote === -1) down += 1;
          return { ...t, vote_up: up, vote_down: down };
        }),
      };
    },
  );
  qc.setQueryData<Record<string, 1 | -1>>(["user-votes", cafeId], (old) => {
    const next = { ...(old ?? {}) };
    if (nextVote) next[tagKey] = nextVote;
    else delete next[tagKey];
    return next;
  });
}
export function useVoteTag() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { cafeId: string; tagKey: string; vote: 1 | -1 }) =>
      api.voteTag(vars.cafeId, vars.tagKey, vars.vote),
    onMutate: (vars) => {
      const prev = qc.getQueryData<Record<string, 1 | -1>>(["user-votes", vars.cafeId])?.[vars.tagKey];
      applyOptimisticVote(qc, vars.cafeId, vars.tagKey, prev, vars.vote);
    },
    onError: (_e, vars) => {
      invalidateCafeDetail(qc, vars.cafeId);
      qc.invalidateQueries({ queryKey: ["user-votes", vars.cafeId] });
    },
    onSuccess: (_data, vars) => {
      invalidateCafeDetail(qc, vars.cafeId);
      qc.invalidateQueries({ queryKey: ["user-votes", vars.cafeId] });
    },
  });
}

export function useClearVote() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { cafeId: string; tagKey: string }) =>
      api.clearVote(vars.cafeId, vars.tagKey),
    onMutate: (vars) => {
      const prev = qc.getQueryData<Record<string, 1 | -1>>(["user-votes", vars.cafeId])?.[vars.tagKey];
      applyOptimisticVote(qc, vars.cafeId, vars.tagKey, prev, undefined);
    },
    onError: (_e, vars) => {
      invalidateCafeDetail(qc, vars.cafeId);
      qc.invalidateQueries({ queryKey: ["user-votes", vars.cafeId] });
    },
    onSuccess: (_data, vars) => {
      invalidateCafeDetail(qc, vars.cafeId);
      qc.invalidateQueries({ queryKey: ["user-votes", vars.cafeId] });
    },
  });
}

export function useAddCafeTag() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { cafeId: string; tagKey: string }) =>
      api.addCafeTag(vars.cafeId, vars.tagKey),
    onSuccess: (_data, vars) => {
      invalidateCafeDetail(qc, vars.cafeId);
      qc.invalidateQueries({ queryKey: ["user-votes", vars.cafeId] });
    },
  });
}

export function useDeleteCafeTag() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { cafeId: string; tagKey: string }) =>
      api.deleteCafeTag(vars.cafeId, vars.tagKey),
    onSuccess: (_data, vars) => {
      invalidateCafeDetail(qc, vars.cafeId);
      qc.invalidateQueries({ queryKey: ["user-votes", vars.cafeId] });
    },
  });
}

