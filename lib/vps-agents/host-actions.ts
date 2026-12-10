"use server";

import { revalidatePath } from "next/cache";
import { fail } from "@/lib/action-result";
import { getCurrentUser } from "@/lib/auth/dal";
import { vpsAllocationSchema } from "@/lib/validations/vps-host";
import { saveVpsAllocation } from "./host";
import { isVpsWorkerOwner } from "./worker";

export async function updateVpsAllocation(input: unknown) {
  const user = await getCurrentUser();
  if (!isVpsWorkerOwner(user.email)) return fail("A configuração da VPS exige acesso administrativo.");
  const parsed = vpsAllocationSchema.safeParse(input);
  if (!parsed.success) return fail("Confira os valores de CPU e RAM.");
  const result = await saveVpsAllocation(user.id, parsed.data);
  if (result.ok) revalidatePath("/agents/vps");
  return result;
}
