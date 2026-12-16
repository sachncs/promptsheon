import { CapabilityNav } from '@/components/brand/capability-nav';

/** Every page of one capability, under the navigation that links them to each other. */
export default async function CapabilityLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ capabilityId: string }>;
}) {
  const { capabilityId } = await params;
  return (
    <div className="space-y-6">
      <CapabilityNav capabilityId={capabilityId} />
      {children}
    </div>
  );
}
