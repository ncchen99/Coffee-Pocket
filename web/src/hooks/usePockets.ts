import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as api from "@/lib/api";
import { useAuth } from "@/hooks/useAuth";

export function useSubmitReport() {
  return useMutation({
    mutationFn: api.submitReport,
  });
}

export function usePockets() {
  const { user } = useAuth();
  return useQuery({
    // user-scoped key —— 切換帳號時不會拿到上一位使用者的快取。
    queryKey: ["pockets", user?.id ?? null],
    queryFn: api.fetchPockets,
    enabled: !!user,
  });
}

export function usePocketItems(pocketId: string | null) {
  return useQuery({
    queryKey: ["pocket-items", pocketId],
    queryFn: () => api.fetchPocketItems(pocketId!),
    enabled: !!pocketId,
  });
}

/**
 * 所有口袋的 items —— 單一 `user_pocket_cafes` RPC(Batch A),取代 N 個平行 RPC。
 * `pocketIds` 只用來判斷「是否有口袋」與作為快取 key 的一部分(口袋增減時重抓)。
 */
export function useAllPocketsItems(pocketIds: string[] | undefined, enabled: boolean = true) {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["all-pocket-items", user?.id ?? null, pocketIds],
    queryFn: api.fetchAllUserPocketItems,
    enabled: enabled && !!user && !!pocketIds && pocketIds.length > 0,
  });
}


export function useCreatePocket() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.createPocket,
    onSuccess: () => qc.invalidateQueries({ queryKey: ["pockets"] }),
  });
}

export function useUpdatePocket() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: {
      id: string;
      patch: Parameters<typeof api.updatePocket>[1];
    }) => api.updatePocket(vars.id, vars.patch),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["pockets"] }),
  });
}

export function useDeletePocket() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.deletePocket,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["pockets"] });
      qc.invalidateQueries({ queryKey: ["pocket-items"] });
      qc.invalidateQueries({ queryKey: ["all-pocket-items"] });
    },
  });
}

export function useAddToPocket() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { pocketId: string; cafeId: string; note?: string }) =>
      api.addToPocket(vars.pocketId, vars.cafeId, vars.note),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ["pockets"] });
      qc.invalidateQueries({ queryKey: ["pocket-items", vars.pocketId] });
      qc.invalidateQueries({ queryKey: ["cafe-in-pocket", vars.cafeId] });
      qc.invalidateQueries({ queryKey: ["all-pocket-items"] });
    },
  });
}

export function useRemoveFromPocket() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { pocketId: string; cafeId: string }) =>
      api.removeFromPocket(vars.pocketId, vars.cafeId),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ["pockets"] });
      qc.invalidateQueries({ queryKey: ["pocket-items", vars.pocketId] });
      qc.invalidateQueries({ queryKey: ["cafe-in-pocket", vars.cafeId] });
      qc.invalidateQueries({ queryKey: ["all-pocket-items"] });
    },
  });
}

export function useIsCafeInPocket(cafeId: string | null) {
  return useQuery({
    queryKey: ["cafe-in-pocket", cafeId],
    queryFn: () => api.isCafeInAnyPocket(cafeId!),
    enabled: !!cafeId,
  });
}
