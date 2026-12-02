import React from 'react';
import { CartDrawer } from './components/CartDrawer';
import { Footer } from './components/Footer';
import { Navbar } from './components/Navbar';
import { SearchModal } from './components/SearchModal';
import { StoreProvider, useStore } from './context/StoreContext';
import { AccountPage } from './pages/AccountPage';
import { AdminDashboardPage } from './pages/AdminDashboardPage';
import { CartPage } from './pages/CartPage';
import { CheckoutPage } from './pages/CheckoutPage';
import { HomePage } from './pages/HomePage';
import { AboutPage, ContactPage, FaqsPage, LegalPage, SizeGuidePage } from './pages/InfoPages';
import { ProductDetailPage } from './pages/ProductDetailPage';
import { ShopPage } from './pages/ShopPage';
import { TrackOrderPage } from './pages/TrackOrderPage';

function StoreRouter() {
  const { route } = useStore();
  const path = route.split('?')[0] || '/';

  if (path === '/') return <HomePage />;
  if (path === '/shop') return <ShopPage mode="all" />;
  if (path === '/new-arrivals') return <ShopPage mode="new" />;
  if (path === '/best-sellers') return <ShopPage mode="best" />;
  if (path === '/collections') return <ShopPage mode="collections" />;
  if (path.startsWith('/product/')) {
    const slug = path.replace('/product/', '');
    return <ProductDetailPage slug={slug} />;
  }
  if (path === '/cart') return <CartPage />;
  if (path === '/checkout') return <CheckoutPage />;
  if (path === '/account') return <AccountPage defaultTab="orders" />;
  if (path === '/orders') return <AccountPage defaultTab="orders" />;
  if (path === '/track-order') return <TrackOrderPage />;
  if (path === '/admin') return <AdminDashboardPage />;
  if (path === '/about') return <AboutPage />;
  if (path === '/contact') return <ContactPage />;
  if (path === '/faqs') return <FaqsPage />;
  if (path === '/size-guide') return <SizeGuidePage />;

  if (path === '/privacy-policy') {
    return (
      <LegalPage
        title="Privacy Policy"
        sections={[
          {
            heading: 'Data Collection & Usage',
            body: 'ZEVRN Apparel Private Limited collects only the personal information required to fulfill your orders, verify Razorpay transactions, and coordinate shipping across India.',
          },
          {
            heading: 'Payment Security',
            body: 'ZEVRN never stores raw debit/credit card numbers or UPI PINs. All online payments are processed over encrypted Razorpay gateways with server-side signature verification.',
          },
        ]}
      />
    );
  }

  if (path === '/terms') {
    return (
      <LegalPage
        title="Terms & Conditions"
        sections={[
          {
            heading: 'Pricing & Currency',
            body: 'All prices listed on zevrn.in are in Indian Rupees (INR ₹) and inclusive of applicable GST.',
          },
          {
            heading: 'Order Acceptance',
            body: 'Orders are confirmed upon successful Razorpay payment verification or Cash on Delivery confirmation and are subject to size-wise inventory availability.',
          },
        ]}
      />
    );
  }

  if (path === '/shipping-policy') {
    return (
      <LegalPage
        title="Shipping Policy"
        sections={[
          {
            heading: 'Dispatch & Transit Times',
            body: 'Orders are dispatched from our Mumbai fulfillment center within 24–48 business hours. Metro deliveries take 2–3 business days; pan-India standard deliveries take 3–6 business days.',
          },
          {
            heading: 'Shipping Rates',
            body: 'Complimentary standard shipping on prepaid orders above ₹2,499. Orders below ₹2,499 incur a flat ₹99 shipping charge. Cash on Delivery orders carry a ₹49 handling fee.',
          },
        ]}
      />
    );
  }

  if (path === '/return-refund-policy') {
    return (
      <LegalPage
        title="Return & Refund Policy"
        sections={[
          {
            heading: '7-Day Return & Exchange Window',
            body: 'Items may be returned or exchanged within 7 days of delivery provided garments remain unworn, unwashed, and with original tags intact.',
          },
          {
            heading: 'Refund Processing',
            body: 'Approved prepaid refunds are credited back to the original payment source within 5–7 business days via Razorpay.',
          },
        ]}
      />
    );
  }

  return <HomePage />;
}

export default function App() {
  return (
    <StoreProvider>
      <div className="min-h-screen flex flex-col bg-[#FAFAFA] text-[#09090B]">
        <Navbar />
        <main className="flex-1">
          <StoreRouter />
        </main>
        <Footer />
        <CartDrawer />
        <SearchModal />
      </div>
    </StoreProvider>
  );
}
