import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { controlPlaneUserFetch } from "@/lib/control-plane";
import { relayJsonResponse } from "@/lib/control-plane-json-proxy";

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ owner: string; name: string; number: string }> }
) {
  const { owner, name, number } = await params;
  try {
    return relayJsonResponse(
      await controlPlaneUserFetch(
        `/pull-requests/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${encodeURIComponent(number)}/files`
      )
    );
  } catch (error) {
    console.error("Failed to fetch pull request files:", error);
    return NextResponse.json({ error: "Failed to fetch pull request files" }, { status: 500 });
  }
}
