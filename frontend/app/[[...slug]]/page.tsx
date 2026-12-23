import { notFound } from "next/navigation";
import { Workspace } from "@/components/workspace";
import { parseRoute } from "@/lib/route";

export default async function Page({ params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug = [] } = await params;
  if (!parseRoute(`/${slug.join("/")}`)) notFound();
  return <Workspace />;
}
