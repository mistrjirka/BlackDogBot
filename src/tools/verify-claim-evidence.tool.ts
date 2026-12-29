import { tool } from "ai";
import { z } from "zod";
import type { VariableStore } from "../utils/variable-store.js";

const claimSchema = z.object({
  claim: z.string().min(5).max(450).describe("Concrete factual claim being checked; one assertion per item."),
  sourceVariable: z.string().min(1).max(155).describe("Name of saved actual source or derived excerpt, not a search-snippet variable."),
  exactQuote: z.string().min(12).max(1100).describe("Verbatim passage from the retrieved source. A matching quote is NOT proof of the conclusion."),
  claimedPlatform: z.string().trim().min(1).max(64).optional().describe("Optional product or platform identifier in the claim. Check version and scope yourself."),
});

const inputSchema = z.object({ claims: z.array(claimSchema).min(1).max(5) });

/** Normalize layout and HTML markup for literal evidence lookup, not semantic scoring. */
function normalizeText(value: string): string {
  return value.replace(/<[^>]*>/g, " ")
    .replace(/&(?:amp|nbsp|lt|gt|quot);/gi, match => {
      const values: Record<string, string> = { "&amp;": "&", "&nbsp;": " ", "&lt;": "<", "&gt;": ">", "&quot;": '"' };
      return values[match.toLowerCase()] ?? match;
    })
    .replace(/\s+/g, " ").trim();
}

/** Deterministic proof that a quote exists; never presents entailment as machine-verified. */
export function createVerifyClaimEvidenceTool(getStore: () => VariableStore | null) {
  return tool({
    description: "Check proposed research claims against exact passages in previously retrieved blackboard source content. Flags missing quotes and different numbered models in a product family; preserves the actual retrieved source URL. A FOUND quote does NOT prove the claim or its implications. Use for consequential/uncertain claims before answering; evaluate entailment yourself. Returns a saved evidence ledger variable.",
    inputSchema,
    execute: async ({ claims }: z.infer<typeof inputSchema>) => {
      const store = getStore();
      if (!store) return { ok: false, error: "no_active_blackboard" };
      const results = claims.map(({ claim, sourceVariable, exactQuote, claimedPlatform }) => {
        let originalVariable = sourceVariable;
        let depth = 0;
        while (store.getSourceKind(originalVariable) === "derived" && depth++ < 16) {
          const parent = store.getDerivedFrom(originalVariable);
          if (!parent) break;
          originalVariable = parent;
        }
        const source = store.get(originalVariable);
        const sourceKind = store.getSourceKind(originalVariable);
        const sourceUrl = store.getSourceUrl(originalVariable) ?? null;
        if (source === undefined || sourceKind === "derived") {
          return { claim, sourceVariable, originalVariable, sourceUrl: null,
            status: source === undefined && originalVariable === sourceVariable ? "missing_source_variable" : "primary_source_unavailable", quoteFound: false,
            note: "Original retrieved page unavailable; cannot verify a derived excerpt." };
        }
        const rawText = typeof source === "string" ? source : JSON.stringify(source);
        const haystack = normalizeText(rawText);
        const quote = normalizeText(exactQuote);
        const quoteFound = quote.length > 0 && haystack.includes(quote);
        // A different numbered model in the same family is a warning, not proof.
        const id = claimedPlatform?.toLowerCase();
        const family = id?.match(/^([a-z]+)\d+$/)?.[1];
        const mentioned: string[] = quote.toLowerCase().match(/\b[a-z]+\d+\b/g) ?? [];
        const scopeMismatch = quoteFound && !!family && !!id && !mentioned.includes(id)
          && mentioned.some(token => token.match(/^[a-z]+/)?.[0] === family);
        const status = !quoteFound ? "quote_not_found" : scopeMismatch ? "scope_mismatch"
          : !sourceUrl ? "source_unattributed" : "passage_found";
        return { claim, sourceVariable, originalVariable, sourceUrl, status, quoteFound,
          quotedPassage: quoteFound ? quote : undefined,
          note: !quoteFound ? "Quote not found in this saved response. Check that the selected variable contains the relevant page or section."
            : scopeMismatch ? "The passage names a different model in the same family. Check which one the claim concerns."
              : !sourceUrl ? "Exact quote exists but source URL is untracked. No semantic entailment or provenance verification."
                : "Exact passage exists in a URL-attributed source; this does not establish that the passage entails the claim.",
        };
      });
      const saved = store.maybeCapture("evidence", results, true);
      const ledgerVariable = saved && typeof saved === "object" && "variable" in saved
        ? (saved as { variable: string }).variable : null;
      return { ok: true, ledgerVariable, results,
        caution: "Quotation matching and simple platform checks ONLY; check logical entailment, dates, and contrary evidence manually." };
    },
  });
}
