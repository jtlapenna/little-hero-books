// Monitoring dashboard page
import HealthDashboard from '@/components/monitoring/health-dashboard';

export default function MonitoringPage() {
  return (
    <div className="min-h-screen bg-gray-50">
      <div className="admin-container">
        <div className="py-6">
          <div className="min-w-0">
            <div className="mb-8">
              <h1 className="admin-title">System Monitoring</h1>
              <p className="mt-2 text-gray-600">
                Monitor system health, performance, and error tracking
              </p>
            </div>
            
            <HealthDashboard refreshInterval={30000} />
          </div>
        </div>
      </div>
    </div>
  );
}

