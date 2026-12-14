## Backend – FixMate

**Main File:** `index.js`

**GitHub Repository:** [https://github.com/Gyanadewan/fixmate-server]

### Technologies Used
- Node.js
- Express.js
- MongoDB
- Better Auth
- Stripe API
- CORS
- dotenv

### Key Features
- MongoDB database connection
- User session and role verification
- Customer booking management
- Technician service management
- Booking status updates
- Admin dashboard and service approval
- User and role management
- Customer reviews
- Stripe checkout and payment verification
- Community post creation and retrieval
- API error handling

### API Categories
- Authentication & Authorization
- Services
- Bookings
- Reviews
- Technician Dashboard
- Admin Dashboard
- Payments
- Community Posts

## Backend Setup
- Node.js and npm required.
- Install dependencies using `npm install`.
- Start server using `npm run dev`.

## Environment Configuration
- Configure MongoDB connection.
- Set frontend and authentication URLs.
- Configure Stripe secret key.
- Keep `.env` private.

## CORS Configuration
- Express CORS middleware.
- Handles cross-origin requests.
- Enables frontend-backend communication.

## Error Handling
- Handles invalid requests.
- Manages database errors.
- Returns appropriate HTTP status codes.

### Installation
```bash
git clone (https://github.com/Gyanadewan/fixmate-server)
cd fixmate-server
npm install
```

Create a `.env` file and configure the required environment variables.

Run the server:
```bash
npm run dev
```

**Developer:** Gyana Ratan Dewan

[GitHub](https://github.com/Gyanadewan) | [Portfolio](https://gyana-dewan.vercel.app)