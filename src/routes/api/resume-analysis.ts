import { createFileRoute } from "@tanstack/react-router";
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  analyzeResumeViaGateway,
  getResumeAnalysisModelVersion,
  ResumeAiGatewayError,
} from "@/lib/resume-ai-gateway.server";
import { getLovableAiGatewayRunId } from "@/lib/ai-gateway.server";
import { ApiAuthError, authenticateRequest } from "@/lib/api-auth.server";
import type { Database } from "@/lib/supabase/types";
import { SupabaseResumeAnalysisRepository } from "@/repositories/supabase-resume-analysis.repository";
import { createResumeAnalysisService } from "@/services/resume-analysis.service";
import type {
  AiAnalysisPromptContext,
  ResumeAnalysisResponse,
  ResumeAnalysisRequest,
  ResumeAnalysisErrorCode,
} from "@/types/resume-analysis";

/**
 * Builds a resume-analysis service bound to the caller's own Supabase client.
 *
 * API routes run on the server, where the browser client has no persisted
 * session. The singleton service would therefore fail with
 * "Authentication required" and surface as an HTTP 500, so every request gets
 * its own repository scoped to the verified bearer token.
 */
function serviceForRequest(request: Request) {
  return authenticateRequest(request).then(({ supabase, userId }) => ({
    userId,
    service: createResumeAnalysisService(
      new SupabaseResumeAnalysisRepository(
        supabase as unknown as SupabaseClient<Database>,
        userId,
      ),
    ),
  }));
}

function authErrorResponse(error: unknown): Response {
  const status = error instanceof ApiAuthError ? error.status : 401;
  const message = error instanceof Error ? error.message : "Sign in to use this feature.";
  return Response.json(
    {
      success: false,
      data: null,
      error: {
        code: "AUTH_REQUIRED" as ResumeAnalysisErrorCode,
        message,
        retryable: false,
      },
    } satisfies ResumeAnalysisResponse,
    { status },
  );
}

export const Route = createFileRoute("/api/resume-analysis")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const url = new URL(request.url);
        const resumeId = url.searchParams.get("resumeId");

        if (!resumeId || resumeId.trim().length === 0) {
          return Response.json(
            {
              success: false,
              data: null,
              error: {
                code: "PARSE_FAILED" as ResumeAnalysisErrorCode,
                message: "A resumeId query parameter is required",
                retryable: false,
              },
            } satisfies ResumeAnalysisResponse,
            { status: 400 },
          );
        }

        let resumeAnalysisService: ReturnType<typeof createResumeAnalysisService>;
        try {
          ({ service: resumeAnalysisService } = await serviceForRequest(request));
        } catch (error) {
          return authErrorResponse(error);
        }

        try {
          const latestAnalysis = await resumeAnalysisService.getLatestAnalysis(resumeId.trim());

          if (!latestAnalysis || latestAnalysis.status !== "completed") {
            return Response.json(
              {
                success: true,
                data: null,
                error: null,
              } satisfies ResumeAnalysisResponse,
            );
          }

          // Reconstruct the ResumeAnalysisResult shape from the persisted DTO
          const rawAnalysis = latestAnalysis.rawAnalysis as Record<string, unknown> | null;
          const keywordAnalysis = latestAnalysis.keywordAnalysis as Record<string, unknown> | null;

          // Extract breakdown from sectionScores
          const sectionScores = latestAnalysis.sectionScores as Record<
            string,
            { score: number; summary: string; tips: string[] }
          >;
          const breakdown = Object.entries(sectionScores).map(([category, data]) => ({
            category: category as import("@/types/resume-analysis").ScoreCategory,
            label: category.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
            score: data.score,
            maxScore: 100,
            summary: data.summary,
            tips: data.tips ?? [],
          }));

          // Extract keywords from keywordAnalysis
          const keywords = {
            matched: (keywordAnalysis?.matched as string[]) ?? [],
            missing: (keywordAnalysis?.missing as string[]) ?? [],
            irrelevant: (keywordAnalysis?.irrelevant as string[]) ?? [],
            densityScore: breakdown.find((b) => b.category === "keywords")?.score ?? 0,
          };

          const result: import("@/types/resume-analysis").ResumeAnalysisResult = {
            id: latestAnalysis.id,
            userId: latestAnalysis.userId,
            resumeId: latestAnalysis.resumeId,
            status: "completed",
            createdAt: latestAnalysis.createdAt,
            completedAt: latestAnalysis.updatedAt,
            overallScore: latestAnalysis.overallScore,
            atsScore: latestAnalysis.atsCompatibility ?? 0,
            breakdown,
            issues: [],
            suggestions: latestAnalysis.suggestions.map((desc, idx) => ({
              id: `sug-${idx}-${latestAnalysis.id.slice(0, 6)}`,
              section: "overall" as import("@/types/resume-analysis").ResumeSection,
              priority: "medium" as const,
              title: desc.slice(0, 60),
              description: desc,
            })),
            keywords,
            atsCompatibility: {
              score: latestAnalysis.atsCompatibility ?? 0,
              parseable: true,
              issues: [],
              formatWarnings: [],
              standardSections: true,
              contactParseable: true,
            },
            parsedData: {
              fullName: null,
              email: null,
              phone: null,
              location: null,
              summary: null,
              skills: [],
              experienceYears: null,
              educationEntries: [],
              experienceEntries: [],
              certifications: [],
              links: [],
            },
            strengths: latestAnalysis.strengths,
            weaknesses: latestAnalysis.weaknesses,
            targetRole: null,
            modelVersion: "persisted",
          };

          return Response.json(
            {
              success: true,
              data: result,
              error: null,
            } satisfies ResumeAnalysisResponse,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : "Failed to fetch latest analysis";
          return Response.json(
            {
              success: false,
              data: null,
              error: {
                code: "INTERNAL_ERROR" as ResumeAnalysisErrorCode,
                message,
                retryable: true,
              },
            } satisfies ResumeAnalysisResponse,
            { status: 500 },
          );
        }
      },
      POST: async ({ request }) => {
        let body: ResumeAnalysisRequest;
        try {
          body = (await request.json()) as ResumeAnalysisRequest;
        } catch {
          return Response.json(
            {
              success: false,
              data: null,
              error: {
                code: "PARSE_FAILED" as ResumeAnalysisErrorCode,
                message: "Invalid request body format",
                retryable: false,
              },
            } satisfies ResumeAnalysisResponse,
            { status: 400 },
          );
        }

        const resumeId = body.resumeId?.trim();
        if (!resumeId) {
          return Response.json(
            {
              success: false,
              data: null,
              error: {
                code: "PARSE_FAILED" as ResumeAnalysisErrorCode,
                message: "A resumeId is required",
                retryable: false,
              },
            } satisfies ResumeAnalysisResponse,
            { status: 400 },
          );
        }

        console.log("[ResumeAnalysis API] Received analysis POST request for resumeId:", resumeId);

        // Step 1: Authenticated user
        let authedCtx: { supabase: SupabaseClient<Database>; userId: string };
        try {
          authedCtx = await authenticateRequest(request);
          console.log("[ResumeAnalysis API] Step 1: User authenticated.", { userId: authedCtx.userId });
        } catch (error) {
          console.warn("[ResumeAnalysis API] Auth verification failed:", error instanceof Error ? error.message : error);
          return authErrorResponse(error);
        }

        const { supabase, userId } = authedCtx;

        // Step 2: Fetch resume from Supabase & verify resume belongs to user
        try {
          const { data: resumeRow, error: resumeQueryErr } = await supabase
            .from("resumes")
            .select("id, user_id, storage_path, mime_type, file_name")
            .eq("id", resumeId)
            .maybeSingle();

          console.log("[ResumeAnalysis API] Step 2: Resume record query result:", {
            resumeId,
            found: Boolean(resumeRow),
            matchesUser: resumeRow ? resumeRow.user_id === userId : false,
            error: resumeQueryErr?.message ?? null,
          });

          if (resumeQueryErr) {
            console.error("[ResumeAnalysis API] Supabase query error:", resumeQueryErr.message);
            return Response.json(
              {
                success: false,
                data: null,
                error: {
                  code: "INTERNAL_ERROR" as ResumeAnalysisErrorCode,
                  message: `Database query error: ${resumeQueryErr.message}`,
                  retryable: true,
                },
              } satisfies ResumeAnalysisResponse,
              { status: 500 },
            );
          }

          if (!resumeRow) {
            console.warn("[ResumeAnalysis API] Resume not found in database:", resumeId);
            return Response.json(
              {
                success: false,
                data: null,
                error: {
                  code: "PARSE_FAILED" as ResumeAnalysisErrorCode,
                  message: `Resume not found with ID ${resumeId}.`,
                  retryable: false,
                },
              } satisfies ResumeAnalysisResponse,
              { status: 404 },
            );
          }

          if (resumeRow.user_id !== userId) {
            console.warn("[ResumeAnalysis API] Resume owner mismatch:", { resumeUserId: resumeRow.user_id, userId });
            return Response.json(
              {
                success: false,
                data: null,
                error: {
                  code: "AUTH_REQUIRED" as ResumeAnalysisErrorCode,
                  message: "Resume does not belong to the authenticated user.",
                  retryable: false,
                },
              } satisfies ResumeAnalysisResponse,
              { status: 403 },
            );
          }
        } catch (err) {
          console.error("[ResumeAnalysis API] Resume verification exception:", err);
          return Response.json(
            {
              success: false,
              data: null,
              error: {
                code: "INTERNAL_ERROR" as ResumeAnalysisErrorCode,
                message: `Resume verification failed: ${err instanceof Error ? err.message : String(err)}`,
                retryable: true,
              },
            } satisfies ResumeAnalysisResponse,
            { status: 500 },
          );
        }

        // Step 3: GROQ_API_KEY environment variable
        const apiKey = process.env.GROQ_API_KEY;
        if (!apiKey) {
          console.error("[ResumeAnalysis API] Step 3: GROQ_API_KEY environment variable is missing.");
          return Response.json(
            {
              success: false,
              data: null,
              error: {
                code: "AI_UNAVAILABLE" as ResumeAnalysisErrorCode,
                message: "AI service is not configured. GROQ_API_KEY is missing.",
                retryable: false,
              },
            } satisfies ResumeAnalysisResponse,
            { status: 500 },
          );
        }

        const resumeAnalysisService = createResumeAnalysisService(
          new SupabaseResumeAnalysisRepository(supabase, userId),
        );

        let pendingAnalysisId: string | null = null;

        try {
          // Create a pending analysis record
          const pendingAnalysis = await resumeAnalysisService.createAnalysis({
            resumeId,
            status: "pending",
          });
          pendingAnalysisId = pendingAnalysis.id;
          console.log("[ResumeAnalysis API] Pending analysis record created:", pendingAnalysisId);

          // Read the candidate's actual resume text
          const { extractResumeText } = await import("@/lib/resume-text-extraction.server");
          const extracted = await extractResumeText(resumeId, userId, supabase);
          console.log("[ResumeAnalysis API] Resume text extraction summary:", {
            source: extracted.source,
            length: extracted.text.length,
          });

          if (extracted.text.trim().length === 0) {
            await resumeAnalysisService.failAnalysis(pendingAnalysis.id, "No text extracted from resume or candidate profile");
            return Response.json(
              {
                success: false,
                data: null,
                error: {
                  code: "PARSE_FAILED" as ResumeAnalysisErrorCode,
                  message:
                    "We could not read any text from this resume. Upload a text-based PDF or DOCX, or complete your profile first.",
                  retryable: false,
                },
              } satisfies ResumeAnalysisResponse,
              { status: 422 },
            );
          }

          // Build the AI prompt context
          const context: AiAnalysisPromptContext = {
            resumeText: extracted.text,
            targetRole: body.targetRole ?? null,
            jobDescription: body.jobDescription ?? null,
            previousScores: null,
            userPreferences: null,
          };

          // Step 4 & 5: Call Groq API & parse response
          console.log("[ResumeAnalysis API] Step 4 & 5: Invoking Groq API for resume analysis...");
          const runId = getLovableAiGatewayRunId(request);
          const aiResult = await analyzeResumeViaGateway(context, {
            apiKey,
            runId,
          });
          console.log("[ResumeAnalysis API] Step 5: Groq response parsed successfully. Overall score:", aiResult.overallScore);

          // Step 6: Complete the analysis in Supabase and return to frontend
          const completedAnalysis = await resumeAnalysisService.completeAnalysis(
            pendingAnalysis.id,
            {
              overallScore: aiResult.overallScore,
              sectionScores: Object.fromEntries(
                aiResult.breakdown.map((b) => [b.category, { score: b.score, summary: b.summary, tips: b.tips }]),
              ),
              strengths: aiResult.strengths,
              weaknesses: aiResult.weaknesses,
              suggestions: aiResult.suggestions.map((s) => s.description),
              atsCompatibility: aiResult.atsScore,
              keywordAnalysis: aiResult.keywords as unknown as Record<string, unknown>,
              rawAnalysis: aiResult as unknown as Record<string, unknown>,
            },
          );

          console.log("[ResumeAnalysis API] Step 6: Analysis flow completed successfully for ID:", completedAnalysis.id);

          return Response.json(
            {
              success: true,
              data: {
                id: completedAnalysis.id,
                userId,
                resumeId: completedAnalysis.resumeId,
                status: "completed",
                createdAt: completedAnalysis.createdAt,
                completedAt: completedAnalysis.updatedAt,
                overallScore: aiResult.overallScore,
                atsScore: aiResult.atsScore,
                breakdown: aiResult.breakdown.map((b) => ({
                  category: b.category,
                  label: b.category.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
                  score: b.score,
                  maxScore: 100,
                  summary: b.summary,
                  tips: b.tips,
                })),
                issues: aiResult.issues.map((issue, idx) => ({
                  id: `issue-${idx}-${Math.random().toString(36).slice(2, 8)}`,
                  ...issue,
                })),
                suggestions: aiResult.suggestions.map((sug, idx) => ({
                  id: `sug-${idx}-${Math.random().toString(36).slice(2, 8)}`,
                  ...sug,
                })),
                keywords: {
                  ...aiResult.keywords,
                  densityScore: aiResult.breakdown.find((b) => b.category === "keywords")?.score ?? 0,
                },
                atsCompatibility: {
                  score: aiResult.atsScore,
                  parseable: true,
                  issues: aiResult.issues
                    .filter((i) => i.section === "overall" && i.severity === "critical")
                    .map((i) => i.description),
                  formatWarnings: aiResult.issues
                    .filter((i) => i.severity === "warning")
                    .map((i) => i.description),
                  standardSections: true,
                  contactParseable: aiResult.parsedData.email !== null,
                },
                parsedData: aiResult.parsedData,
                strengths: aiResult.strengths,
                weaknesses: aiResult.weaknesses,
                targetRole: body.targetRole ?? null,
                modelVersion: getResumeAnalysisModelVersion(),
              },
              error: null,
            } satisfies ResumeAnalysisResponse,
          );
        } catch (error) {
          console.error("[ResumeAnalysis API] Analysis execution error:", error);

          if (pendingAnalysisId) {
            try {
              const failureMessage = error instanceof Error ? error.message : String(error);
              await resumeAnalysisService.failAnalysis(pendingAnalysisId, failureMessage);
            } catch (failErr) {
              console.error("[ResumeAnalysis API] Failed to mark pending analysis as failed:", failErr);
            }
          }

          if (error instanceof ResumeAiGatewayError) {
            const statusMap: Record<string, number> = {
              RATE_LIMITED: 429,
              QUOTA_EXCEEDED: 402,
              AI_UNAVAILABLE: 500,
              TIMEOUT: 504,
              PARSE_FAILED: 422,
              INTERNAL_ERROR: 500,
            };
            const status = statusMap[error.code] ?? 500;

            return Response.json(
              {
                success: false,
                data: null,
                error: {
                  code: error.code as ResumeAnalysisErrorCode,
                  message: error.message,
                  retryable: error.retryable,
                },
              } satisfies ResumeAnalysisResponse,
              { status },
            );
          }

          const message = error instanceof Error ? error.message : "Resume analysis failed";
          return Response.json(
            {
              success: false,
              data: null,
              error: {
                code: "INTERNAL_ERROR" as ResumeAnalysisErrorCode,
                message,
                retryable: true,
              },
            } satisfies ResumeAnalysisResponse,
            { status: 500 },
          );
        }
      },
    },
  },
});