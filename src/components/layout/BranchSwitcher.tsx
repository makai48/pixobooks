import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, GitBranch } from "lucide-react";
import { toast } from "sonner";
import {
  setActiveBranch,
  useActiveBranch,
  useBranches,
} from "@/hooks/useBranches";

export default function BranchSwitcher() {
  const { data: branches = [], isLoading, isError } = useBranches();
  const activeId = useActiveBranch();
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDoc = (event: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, []);

  useEffect(() => {
    if (branches.length === 0 || activeId === "all") return;
    if (!branches.some((branch) => branch.id === activeId)) setActiveBranch(branches[0].id);
  }, [activeId, branches]);

  if (isError || branches.length === 0) return null;

  const current = branches.find((branch) => branch.id === activeId);
  const pick = (id: string | "all", label: string) => {
    setActiveBranch(id);
    setOpen(false);
    toast.success(`${label} active`);
  };

  return (
    <div ref={boxRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="btn btn-ghost h-11 px-2 md:px-3 flex items-center gap-1.5 max-w-[190px]"
        aria-haspopup="listbox"
        aria-expanded={open}
        title="Switch branch"
      >
        <GitBranch className="w-5 h-5 shrink-0" />
        <span className="truncate text-xs font-semibold hidden sm:inline">
          {isLoading ? "Branch…" : current?.name || "All branches"}
        </span>
        <ChevronDown className="w-4 h-4 shrink-0" />
      </button>
      {open && (
        <div
          className="absolute right-0 mt-1 w-52 max-md:w-44 paper-card p-1.5 max-md:p-1 z-50"
          role="listbox"
          aria-label="Branches"
        >
          <button
            type="button"
            role="option"
            aria-selected={activeId === "all"}
            onClick={() => pick("all", "All branches")}
            className="w-full flex items-center gap-1.5 px-2 h-9 rounded-md text-xs hover:bg-ink/5"
          >
            <span className="w-3.5 shrink-0">
              {activeId === "all" && <Check className="w-3.5 h-3.5" />}
            </span>
            All branches
          </button>
          {branches.map((branch) => (
            <button
              key={branch.id}
              type="button"
              role="option"
              aria-selected={activeId === branch.id}
              onClick={() => pick(branch.id, branch.name)}
              className="w-full flex items-center gap-1.5 px-2 h-9 rounded-md text-xs hover:bg-ink/5 min-w-0"
            >
              <span className="w-3.5 shrink-0">
                {activeId === branch.id && <Check className="w-3.5 h-3.5" />}
              </span>
              <span className="truncate">{branch.name}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
