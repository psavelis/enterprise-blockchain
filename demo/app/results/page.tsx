"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, FileText } from "lucide-react";
import { Container } from "@/components/layout/container";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ProofBox } from "@/components/results/proof-box";
import { RailConfirmation } from "@/components/results/rail-confirmation";
import { SecurityStatus } from "@/components/results/security-status";
import { useSettlement } from "@/context/settlement-context";

export default function ResultsPage() {
  const router = useRouter();
  const { status, result, rail, proofReport, reset } = useSettlement();

  useEffect(() => {
    if (status !== "completed" || !result) {
      router.push("/");
    }
  }, [status, result, router]);

  const handleNewSettlement = () => {
    reset();
    router.push("/");
  };

  if (status !== "completed" || !result) {
    return (
      <Container>
        <div className="flex items-center justify-center py-16">
          <p className="text-muted-foreground">Loading...</p>
        </div>
      </Container>
    );
  }

  const proof = result.blockProof;
  const report =
    proofReport?.proofId === proof.id &&
    proofReport.proofHex === proof.proof &&
    proofReport.stateRoot === proof.stateRoot &&
    proofReport.txCount === proof.txCount &&
    proofReport.rail === rail
      ? proofReport
      : null;
  const verified =
    report?.proverType === "stone" && report.verificationResult === "VALID";
  const simulated =
    report?.proverType === "mock" && report.verificationResult === "SIMULATED";
  const railData = result.rails[rail];

  return (
    <Container>
      <div className="space-y-8">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 rounded-full bg-secondary flex items-center justify-center">
              <FileText className="w-6 h-6 text-muted-foreground" />
            </div>
            <div>
              <h1 className="text-2xl font-bold">Settlement receipt</h1>
              <p className="text-muted-foreground">
                {verified
                  ? "The local Stone verifier accepted the enrolled debit proof."
                  : simulated
                    ? "The mock prover generated this demonstration receipt."
                    : "A matching, successful proof report is unavailable."}
              </p>
            </div>
          </div>
          <Badge
            data-testid="receipt-status"
            variant={verified ? "success" : "secondary"}
          >
            {verified
              ? "Proof verified"
              : simulated
                ? "Simulated"
                : "Unverified"}
          </Badge>
        </div>

        <ProofBox proof={result.blockProof} proofReport={report} />

        {railData && <RailConfirmation rail={rail} data={railData} />}

        <SecurityStatus
          pqVerified={
            report?.proverType === "stone" && result.security.pqVerified
          }
          mpcActive={
            report?.proverType === "stone" && result.security.mpcActive
          }
        />

        <div className="flex justify-center pt-4">
          <Button onClick={handleNewSettlement} size="lg" className="gap-2">
            Start New Settlement
            <ArrowRight className="w-4 h-4" />
          </Button>
        </div>
      </div>
    </Container>
  );
}
