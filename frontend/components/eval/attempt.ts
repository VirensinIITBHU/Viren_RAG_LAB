import { errorText } from "@/lib/api";
import { toast } from "../ui/overlays";

/** Runs an action and reports a failure; true if it worked. */
export async function attempt(action: () => Promise<unknown>) {
  try {
    await action();
    return true;
  } catch (e) {
    toast(errorText(e), "error");
    return false;
  }
}
