import { Navigate, Route, Routes } from "react-router-dom";
import { useAuthOptional } from "../features/auth/auth-context.js";
import { Header } from "./Header.js";
import { ProtectedRoute } from "./ProtectedRoute.js";
import { LoginPage } from "../features/auth/LoginPage.js";
import { RegisterPage } from "../features/auth/RegisterPage.js";
import { DiscoverPage } from "../features/events/DiscoverPage.js";
import { EventDetailPage } from "../features/events/EventDetailPage.js";
import { WaitingRoomPage } from "../features/events/WaitingRoomPage.js";
import { MyBookingsPage } from "../features/bookings/MyBookingsPage.js";
import { AdminEventsPage } from "../features/admin/AdminEventsPage.js";
import { EventFormPage } from "../features/admin/EventFormPage.js";

export function App() {
  const auth = useAuthOptional();
  const user = auth?.user ?? null;

  return (
    <div className="min-h-screen bg-paper">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:bg-accent focus:px-3 focus:py-2 focus:font-semibold"
      >
        Skip to content
      </a>
      {user ? <Header user={user} onSignOut={() => auth?.signOut()} /> : null}
      <div id="main">
        <Routes>
          <Route path="/" element={<Navigate to={user ? "/events" : "/login"} replace />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route
            path="/events"
            element={
              <ProtectedRoute>
                <DiscoverPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/events/:id"
            element={
              <ProtectedRoute>
                <EventDetailPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/events/:id/waiting-room"
            element={
              <ProtectedRoute>
                <WaitingRoomPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/bookings"
            element={
              <ProtectedRoute>
                <MyBookingsPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/admin/events"
            element={
              <ProtectedRoute adminOnly>
                <AdminEventsPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/admin/events/new"
            element={
              <ProtectedRoute adminOnly>
                <EventFormPage mode="new" />
              </ProtectedRoute>
            }
          />
          <Route
            path="/admin/events/:id/edit"
            element={
              <ProtectedRoute adminOnly>
                <EventFormPage mode="edit" />
              </ProtectedRoute>
            }
          />
          <Route path="*" element={<Navigate to={user ? "/events" : "/login"} replace />} />
        </Routes>
      </div>
    </div>
  );
}
