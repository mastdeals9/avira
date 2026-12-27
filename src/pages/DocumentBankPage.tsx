import React from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, FolderArchive } from 'lucide-react';
import { Layout } from '../components/Layout';
import { UniversalDocumentBankTable } from '../components/documents/UniversalDocumentBankTable.tsx';

export const DocumentBankPage: React.FC = () => {
  const navigate = useNavigate();
  return (
    <Layout>
      <div className="p-2 sm:p-4 max-w-[1600px] mx-auto space-y-4 animate-in fade-in duration-150">
        {/* Page Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 pb-3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => navigate(-1)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition"
              title="Back to previous screen"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Back
            </button>
            <div className="p-2 bg-blue-600 text-white rounded-xl shadow-sm">
              <FolderArchive className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-lg sm:text-xl font-bold text-slate-900 tracking-tight">
                Universal Document Bank
              </h1>
              <p className="text-xs text-slate-500">
                Central technical-document library organized by Product → Manufacturer / Company → Documents
              </p>
            </div>
          </div>
        </div>

        {/* Main Document Bank Table & Workspace */}
        <UniversalDocumentBankTable />
      </div>
    </Layout>
  );
};

