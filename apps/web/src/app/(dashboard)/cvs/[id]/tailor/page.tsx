import Link from 'next/link';
import { auth } from '@clerk/nextjs/server';
import { redirect } from 'next/navigation';

import { getUsage } from '@/lib/billingApi';
import { TailoringWorkspace } from '@/components/tailoring/TailoringWorkspace';

export const metadata = { title: 'Tailor CV for Job — CVPilot' };

interface Props {
  params: Promise<{ id: string }>;
}

export default async function TailorPage({ params }: Props) {
  const { id } = await params;
  const { getToken, userId } = await auth();
  if (!userId) redirect('/sign-in');

  const token = await getToken();
  const usage = token ? await getUsage(token).catch(() => null) : null;
  const tailoring = usage?.usage.tailorings;

  return (
    <div className="flex h-screen flex-col">
      <header className="flex items-center gap-4 border-b border-gray-200 bg-white px-4 py-3">
        <Link href="/cvs" className="text-sm text-indigo-600 hover:underline">
          ← My CVs
        </Link>
        <h1 className="font-semibold text-gray-900">Tailor for job</h1>
      </header>
      <div className="flex-1 overflow-y-auto">
        {tailoring && tailoring.limit !== 0 ? (
          <TailoringWorkspace masterCvId={id} usage={tailoring} />
        ) : (
          <section className="mx-auto mt-8 max-w-lg rounded-xl border bg-white p-6">
            <h2 className="text-lg font-semibold">
              {tailoring ? 'CV tailoring is a Pro feature' : 'We couldn’t check your plan'}
            </h2>
            <p className="my-4 text-sm text-gray-600">
              {tailoring
                ? 'You can edit this CV for free. Upgrade to Pro to tailor it to a specific job description.'
                : 'Refresh this page to try again. You can still edit your CV manually.'}
            </p>
            <div className="flex flex-wrap gap-5 text-sm font-medium text-indigo-700">
              <Link href={`/cvs/${id}/edit`}>Edit this CV</Link>
              {tailoring && <Link href="/#pricing">View Pro pricing</Link>}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
