
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { MongoClient, ObjectId } from "mongodb";

dotenv.config();

const app = express();

const PORT = process.env.PORT || 5000;
const FRONTEND_URL = process.env.FRONTEND_URL;
const BETTER_AUTH_URL =
  process.env.BETTER_AUTH_URL || FRONTEND_URL;

const DB_NAME = process.env.DB_NAME || "fixmate";
const USERS_COLLECTION = process.env.USERS_COLLECTION || "user";
const SESSIONS_COLLECTION = process.env.SESSIONS_COLLECTION || "session";

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
const STRIPE_CURRENCY = process.env.STRIPE_CURRENCY || "usd";

if (!process.env.MONGODB_URI) {
  throw new Error("MONGODB_URI is missing in .env");
}

const ROLES = ["customer", "technician", "admin"];

const BOOKING_STATUSES = [
  "pending",
  "accepted",
  "rejected",
  "in_progress",
  "completed",
  "cancelled",
];

const SERVICE_STATUSES = [
  "pending",
  "approved",
  "rejected",
];

const ACTIVE_BOOKING_STATUSES = [
  "pending",
  "accepted",
  "in_progress",
];

const BOOKING_TRANSITIONS = {
  pending: ["accepted", "rejected", "cancelled"],
  accepted: ["in_progress", "cancelled"],
  in_progress: ["completed", "cancelled"],
  completed: [],
  rejected: [],
  cancelled: [],
};

app.use(express.json({ limit: "8mb" }));

app.use(
  cors({
    origin: FRONTEND_URL,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);

const client = new MongoClient(process.env.MONGODB_URI);

let db;
let users;
let sessions;
let services;
let bookings;
let payments;
let technicianProfiles;
let reviews;
let contactMessages;

// -------------------- HELPERS --------------------

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function toId(value) {
  if (!value) return null;

  if (value instanceof ObjectId) return value;

  const stringValue = String(value);

  if (!/^[0-9a-fA-F]{24}$/.test(stringValue)) {
    return null;
  }

  return new ObjectId(stringValue);
}

function idVariants(value) {
  const stringValue = String(value);
  const objectId = toId(stringValue);

  const values = [{ $eq: stringValue }];

  if (objectId) {
    values.push({ $eq: objectId });
  }

  return [stringValue, ...(objectId ? [objectId] : [])];
}

function serialize(document) {
  if (!document) return null;

  const id =
    document._id?.toString() ||
    document.id?.toString() ||
    "";

  return {
    ...document,
    _id: id,
    id,
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeStatus(status) {
  return String(status || "")
    .toLowerCase()
    .replaceAll("-", "_")
    .trim();
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function getUserRole(user) {
  return String(user?.role || "customer").toLowerCase();
}

function getUserId(user) {
  return String(user?.id || user?._id || "");
}

function getUserQuery(userId) {
  const stringId = String(userId);
  const objectId = toId(stringId);

  const conditions = [
    { id: stringId },
    { _id: stringId },
  ];

  if (objectId) {
    conditions.push({ _id: objectId });
  }

  return { $or: conditions };
}

async function findUserById(userId) {
  if (!userId) return null;

  return users.findOne(getUserQuery(userId));
}

function getPublicUser(user) {
  return {
    id: getUserId(user),
    name: user.name || "",
    email: user.email || "",
    role: getUserRole(user),
    image: user.image || "",
    phone: user.phone || user.phoneNumber || "",
    address: user.address || "",
    area: user.area || "",
    bio: user.bio || "",
  };
}

function getErrorMessage(error) {
  return error?.message || "Something went wrong";
}

function validateObjectId(id) {
  return Boolean(toId(id));
}

function getBookingQuery(id) {
  const objectId = toId(id);

  if (!objectId) return null;

  return { _id: objectId };
}

function getServiceQuery(id) {
  const objectId = toId(id);

  if (!objectId) return null;

  return { _id: objectId };
}

// -------------------- DATABASE --------------------

let dbConnectionPromise = null;

async function connectDatabase() {
  // Reuse the same connection promise across serverless invocations.
  // This also prevents multiple requests from initializing collections
  // before the first MongoDB connection has completed.
  if (
    db &&
    users &&
    sessions &&
    services &&
    bookings &&
    payments &&
    technicianProfiles &&
    reviews &&
    contactMessages
  ) {
    return db;
  }

  if (dbConnectionPromise) {
    return dbConnectionPromise;
  }

  dbConnectionPromise = (async () => {
    await client.connect();

    db = client.db(DB_NAME);

    users = db.collection(USERS_COLLECTION);
    sessions = db.collection(SESSIONS_COLLECTION);
    services = db.collection("services");
    bookings = db.collection("bookings");
    payments = db.collection("payments");
    technicianProfiles = db.collection("technicianProfiles");
    reviews = db.collection("reviews");
    contactMessages = db.collection("contactMessages");

    console.log("MongoDB connected:", DB_NAME);
    return db;
  })();

  try {
    return await dbConnectionPromise;
  } catch (error) {
    // Allow a later request to retry if the initial connection failed.
    dbConnectionPromise = null;
    db = undefined;
    users = undefined;
    sessions = undefined;
    services = undefined;
    bookings = undefined;
    payments = undefined;
    technicianProfiles = undefined;
    reviews = undefined;
    contactMessages = undefined;
    throw error;
  }
}

// -------------------- DATABASE INITIALIZATION MIDDLEWARE --------------------
// Vercel runs this Express app as a serverless function. There is no reliable
// startup phase for app.listen(), so initialize MongoDB before every route
// that needs collections. The connection itself is cached and reused.
app.use(
  asyncHandler(async (req, res, next) => {
    if (req.path === "/" || req.path === "/api/health") {
      return next();
    }

    await connectDatabase();
    next();
  })
);

// -------------------- BETTER AUTH SESSION --------------------

// Better Auth is hosted by the Next.js frontend. The frontend must forward
// the browser's Cookie header to this Express API (credentials: "include"
// on the client and credentialed CORS on this server).
async function readSession(req) {
  const cookie = req.headers.cookie;

  if (!cookie) {
    return null;
  }

  if (!BETTER_AUTH_URL) {
    console.error("BETTER_AUTH_URL (or FRONTEND_URL) is not configured.");
    return null;
  }

  try {
   const authBaseUrl = BETTER_AUTH_URL.replace(/\/+$/, "");

    const response = await fetch(`${authBaseUrl}/api/auth/get-session`, {
      method: "GET",
      headers: {
        cookie,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      console.warn("Better Auth session validation failed:", response.status);
      return null;
    }

    const data = await response.json();
    return data?.user?.id ? data : null;
  } catch (error) {
    console.error("Unable to validate Better Auth session:", error.message);
    return null;
  }
}

// Verify the Better Auth session and attach the application user to req.user.
// All protected routes use this through requireRole().
async function verifyToken(req) {
  if (req.user) {
    return req.user;
  }

  const sessionData = await readSession(req);
  if (!sessionData?.user?.id) {
    return null;
  }

  const databaseUser = await findUserById(sessionData.user.id);

  // Use the application user record for role/permissions. Better Auth user
  // data is only a fallback for projects where both records are the same.
  const authenticatedUser = databaseUser || sessionData.user;

  req.user = getPublicUser(authenticatedUser);
  req.authSession = sessionData.session || null;

  return req.user;
}

// -------------------- ROLE MIDDLEWARE --------------------

function requireRole(...allowedRoles) {
  return asyncHandler(async (req, res, next) => {
    const user = await verifyToken(req);

    if (!user) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized. Please sign in again.",
      });
    }

    if (!allowedRoles.includes(user.role)) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission",
      });
    }

    next();
  });
}

const requireCustomer = requireRole("customer");
const requireTechnician = requireRole("technician");
const requireAdmin = requireRole("admin");

// -------------------- SERVICE HELPERS --------------------

function normalizeService(service) {
  if (!service) return null;

  const title = service.title || service.name || "Service";

  return {
    ...serialize(service),
    title,
    name: service.name || title,
    technicianId: String(service.technicianId || ""),
    technicianName:
      service.technicianName ||
      "FixMate technician",
    status: normalizeStatus(service.status),
    price: Number(service.price || 0),
    submittedAt: service.submittedAt || service.createdAt || null,
    views: Number(service.views || 0),
    bookingCount: Number(service.bookingCount || 0),
  };
}

function validateService(body) {
  const title = String(body.title || "").trim();
  const category = String(body.category || "").trim();
  const description = String(body.description || "").trim();
  const price = Number(body.price);
  const image = String(body.image || "").trim();

  if (!title || !category || !description) {
    return "Title, category and description are required";
  }

  if (!Number.isFinite(price) || price <= 0) {
    return "Please provide a valid service price";
  }

  if (!image) {
    return "Service image is required";
  }

  return null;
}

// -------------------- BOOKING HELPERS --------------------

function normalizeBooking(booking) {
  if (!booking) return null;

  const customer = isPlainObject(booking.customer)
    ? booking.customer
    : {};
  const customerId = String(
    customer.id ||
    booking.customerId ||
    ""
  );

  return {
    ...serialize(booking),
    serviceTitle:
      booking.serviceTitle ||
      booking.serviceName ||
      "Service",
    technicianName:
      booking.technicianName ||
      booking.technician?.name ||
      "Unassigned technician",
    status: normalizeStatus(booking.status),
    amount: Number(booking.amount ?? booking.servicePrice ?? 0),
    finalAmount:
      booking.finalAmount != null
        ? Number(booking.finalAmount)
        : null,
    customer: {
      id: customerId,
      name: customer.name || booking.customerName || "Customer",
      email: customer.email || booking.customerEmail || "",
      image: customer.image || "",
      phone:
        customer.phone ||
        booking.customerPhone ||
        "Not provided",
      address:
        customer.address ||
        booking.address ||
        "",
    },
  };
}

function getCustomerId(booking) {
  return String(
    booking.customer?.id ||
    booking.customerId ||
    ""
  );
}

function getTechnicianId(booking) {
  return String(
    booking.technicianId ||
    booking.technician?.id ||
    ""
  );
}

function normalizeReview(review) {
  if (!review) return null;

  return {
    ...serialize(review),
    rating: Number(review.rating || 0),
    comment: review.comment || "",
    serviceTitle: review.serviceTitle || "Service",
    technicianName: review.technicianName || "Technician",
    customerName: review.customerName || "Customer",
    createdAt: review.createdAt || null,
  };
}

function normalizeContactMessage(message) {
  if (!message) return null;

  return {
    ...serialize(message),
    name: message.name || "Unknown sender",
    email: message.email || "",
    subject: message.subject || "No subject",
    message: message.message || "",
    status: normalizeStatus(message.status) || "new",
    createdAt: message.createdAt || null,
  };
}

function buildTechnicianProfile(document, user) {
  return {
    name: document?.name || user.name || "",
    email: user.email || "",
    image: document?.image || user.image || "",
    phone: document?.phone || "",
    location: document?.location || document?.area || "",
    bio: document?.bio || "",
    specialties: document?.specialties || "",
    experience: document?.experience || "",
    availability: document?.availability || "Available",
    website: document?.website || "",
  };
}

function getTechnicianProfileQuery(userId) {
  const stringId = String(userId);
  const objectId = toId(stringId);

  const conditions = [
    { technicianId: stringId },
    { userId: stringId },
  ];

  if (objectId) {
    conditions.push({ technicianId: objectId }, { userId: objectId });
  }

  return { $or: conditions };
}

function findTechnicianProfile(userId) {
  return technicianProfiles.findOne(getTechnicianProfileQuery(userId));
}

function toIso(value) {
  if (!value) return "";

  const date = new Date(value);

  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function deriveActivities(normalizedServices, normalizedBookings) {
  const activities = [];

  normalizedServices.forEach((service) => {
    activities.push({
      id: `service-submitted:${service.id}`,
      kind: "service_submitted",
      title: `${service.title} submitted for review`,
      description: "Your service is waiting for admin approval.",
      at: toIso(service.submittedAt || service.createdAt),
    });

    if (service.status === "approved" && service.reviewedAt) {
      activities.push({
        id: `service-approved:${service.id}`,
        kind: "service_approved",
        title: `${service.title} was approved`,
        description: "The service is now visible to customers.",
        at: toIso(service.reviewedAt),
      });
    }

    if (service.status === "rejected" && service.reviewedAt) {
      activities.push({
        id: `service-rejected:${service.id}`,
        kind: "service_rejected",
        title: `${service.title} needs changes`,
        description:
          service.rejectionReason ||
          service.adminNote ||
          "An admin requested changes.",
        at: toIso(service.reviewedAt),
      });
    }
  });

  normalizedBookings.forEach((booking) => {
    const customerName = booking.customer?.name || "a customer";
    const serviceTitle = booking.serviceTitle || "your service";

    activities.push({
      id: `booking-request:${booking.id}`,
      kind: "booking_request",
      title: `New booking request from ${customerName}`,
      description: serviceTitle,
      at: toIso(booking.createdAt),
    });

    if (booking.acceptedAt) {
      activities.push({
        id: `booking-accepted:${booking.id}`,
        kind: "booking_accepted",
        title: `Booking accepted for ${customerName}`,
        description: serviceTitle,
        at: toIso(booking.acceptedAt),
      });
    }

    if (booking.startedAt) {
      activities.push({
        id: `booking-started:${booking.id}`,
        kind: "booking_started",
        title: `Job started for ${customerName}`,
        description: serviceTitle,
        at: toIso(booking.startedAt),
      });
    }

    if (booking.rejectedAt) {
      activities.push({
        id: `booking-rejected:${booking.id}`,
        kind: "booking_rejected",
        title: `Booking declined for ${customerName}`,
        description: serviceTitle,
        at: toIso(booking.rejectedAt),
      });
    }

    if (booking.completedAt) {
      activities.push({
        id: `booking-completed:${booking.id}`,
        kind: "booking_completed",
        title: `Booking completed for ${customerName}`,
        description: `${serviceTitle}${
          booking.amount
            ? ` · $${Number(booking.amount)} earned`
            : ""
        }`,
        at: toIso(booking.completedAt),
      });
    }
  });

  return activities
    .filter((activity) => activity.at)
    .sort((first, second) =>
      second.at.localeCompare(first.at)
    )
    .slice(0, 20);
}

// -------------------- HEALTH --------------------

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    message: "FixMate API is running",
  });
});

// -------------------- PUBLIC SERVICES --------------------

app.get(
  "/api/services",
  asyncHandler(async (req, res) => {
    const filter = {
      status: "approved",
    };

    if (req.query.category) {
      filter.category = String(req.query.category);
    }

    const result = await services
      .find(filter)
      .sort({ createdAt: -1 })
      .toArray();

    res.json({
      success: true,
      services: result.map(normalizeService),
    });
  })
);

app.get(
  "/api/services/:id",
  asyncHandler(async (req, res) => {
    const query = getServiceQuery(req.params.id);

    if (!query) {
      return res.status(400).json({
        success: false,
        message: "Invalid service ID",
      });
    }

    const service = await services.findOne({
      ...query,
      status: "approved",
    });

    if (!service) {
      return res.status(404).json({
        success: false,
        message: "Service not found",
      });
    }

    res.json({
      success: true,
      service: normalizeService(service),
    });
  })
);

// -------------------- CUSTOMER BOOKINGS --------------------

app.post(
  "/api/bookings",
  requireCustomer,
  asyncHandler(async (req, res) => {
    const {
      serviceId,
      date,
      time,
      address,
      notes,
    } = req.body;

    if (!validateObjectId(serviceId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid service ID",
      });
    }

    if (!date || !time || !address) {
      return res.status(400).json({
        success: false,
        message: "Date, time and address are required",
      });
    }

    const service = await services.findOne({
      _id: toId(serviceId),
      status: "approved",
    });

    if (!service) {
      return res.status(404).json({
        success: false,
        message: "Approved service not found",
      });
    }

    // A customer cannot book their own technician service.
    if (
      String(service.technicianId) === String(req.user.id)
    ) {
      return res.status(400).json({
        success: false,
        message: "You cannot book your own service",
      });
    }

    // Prevent duplicate active bookings for the same service.
    const duplicate = await bookings.findOne({
      serviceId: {
        $in: idVariants(serviceId),
      },
      "customer.id": req.user.id,
      status: {
        $in: ACTIVE_BOOKING_STATUSES,
      },
    });

    if (duplicate) {
      return res.status(409).json({
        success: false,
        message: "You already have an active booking for this service",
      });
    }

    const booking = {
      serviceId: service._id,
      serviceTitle: service.title,
      technicianId: String(service.technicianId),
      technicianName: service.technicianName || "",
      customer: {
        id: req.user.id,
        name: req.user.name,
        email: req.user.email,
        phone: req.user.phone || "",
      },
      amount: Number(service.price),
      finalAmount: null,
      date,
      time,
      address,
      notes: notes || "",
      status: "pending",
      paymentStatus: "unpaid",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await bookings.insertOne(booking);

    res.status(201).json({
      success: true,
      message: "Booking request created",
      booking: normalizeBooking({
        ...booking,
        _id: result.insertedId,
      }),
    });
  })
);

app.get(
  "/api/bookings/me",
  requireCustomer,
  asyncHandler(async (req, res) => {
    const result = await bookings
      .find({
        "customer.id": req.user.id,
      })
      .sort({ createdAt: -1 })
      .toArray();

    res.json({
      success: true,
      bookings: result.map(normalizeBooking),
    });
  })
);

app.get(
  "/api/bookings/me/:id",
  requireCustomer,
  asyncHandler(async (req, res) => {
    const query = getBookingQuery(req.params.id);

    if (!query) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking ID",
      });
    }

    const booking = await bookings.findOne({
      ...query,
      "customer.id": req.user.id,
    });

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    res.json({
      success: true,
      booking: normalizeBooking(booking),
    });
  })
);

app.patch(
  "/api/bookings/:id/cancel",
  requireCustomer,
  asyncHandler(async (req, res) => {
    const query = getBookingQuery(req.params.id);

    if (!query) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking ID",
      });
    }

    const booking = await bookings.findOne({
      ...query,
      "customer.id": req.user.id,
    });

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    if (
      !BOOKING_TRANSITIONS[
        normalizeStatus(booking.status)
      ]?.includes("cancelled")
    ) {
      return res.status(400).json({
        success: false,
        message: "This booking cannot be cancelled",
      });
    }

    await bookings.updateOne(query, {
      $set: {
        status: "cancelled",
        cancelledAt: new Date(),
        updatedAt: new Date(),
      },
    });

    res.json({
      success: true,
      message: "Booking cancelled successfully",
    });
  })
);

// -------------------- CUSTOMER REVIEWS --------------------

app.get(
  "/api/reviews/my-reviews",
  requireCustomer,
  asyncHandler(async (req, res) => {
    const result = await reviews
      .find({ customerId: req.user.id })
      .sort({ createdAt: -1 })
      .toArray();

    res.json({
      success: true,
      reviews: result.map(normalizeReview),
    });
  })
);

app.post(
  "/api/reviews",
  requireCustomer,
  asyncHandler(async (req, res) => {
    const { bookingId, rating, comment } = req.body;

    const query = getBookingQuery(bookingId);

    if (!query) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking ID",
      });
    }

    const numericRating = Number(rating);

    if (
      !Number.isInteger(numericRating) ||
      numericRating < 1 ||
      numericRating > 5
    ) {
      return res.status(400).json({
        success: false,
        message: "Rating must be a whole number between 1 and 5",
      });
    }

    const booking = await bookings.findOne({
      ...query,
      "customer.id": req.user.id,
    });

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    if (normalizeStatus(booking.status) !== "completed") {
      return res.status(400).json({
        success: false,
        message: "You can review a booking after it is completed",
      });
    }

    const existingReview = await reviews.findOne({
      bookingId: { $in: idVariants(booking._id.toString()) },
    });

    if (existingReview) {
      return res.status(409).json({
        success: false,
        message: "You have already reviewed this booking",
      });
    }

    const review = {
      bookingId: booking._id,
      serviceId: booking.serviceId || null,
      serviceTitle: booking.serviceTitle || "Service",
      technicianId: String(
        booking.technicianId || booking.technician?.id || ""
      ),
      technicianName:
        booking.technicianName ||
        booking.technician?.name ||
        "Technician",
      customerId: req.user.id,
      customerName: req.user.name || "Customer",
      rating: numericRating,
      comment: String(comment || "").trim(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await reviews.insertOne(review);

    res.status(201).json({
      success: true,
      message: "Review submitted successfully",
      review: normalizeReview({
        ...review,
        _id: result.insertedId,
      }),
    });
  })
);

// -------------------- TECHNICIAN DASHBOARD --------------------

app.get(
  "/api/technician",
  requireTechnician,
  asyncHandler(async (req, res) => {
    const technicianIds = idVariants(req.user.id);

    const [myServices, myBookings, profileDocument] = await Promise.all([
      services
        .find({ technicianId: { $in: technicianIds } })
        .sort({ createdAt: -1 })
        .toArray(),

      bookings
        .find({ technicianId: { $in: technicianIds } })
        .sort({ createdAt: -1 })
        .toArray(),

      findTechnicianProfile(req.user.id),
    ]);

    const normalizedServices = myServices.map(normalizeService);
    const normalizedBookings = myBookings.map(normalizeBooking);

    res.json({
      success: true,
      stats: {
        totalServices: normalizedServices.length,
        approvedServices: normalizedServices.filter(
          (item) => item.status === "approved"
        ).length,
        pendingServices: normalizedServices.filter(
          (item) => item.status === "pending"
        ).length,
        totalBookings: normalizedBookings.length,
        pendingRequests: normalizedBookings.filter(
          (item) => item.status === "pending"
        ).length,
        completedJobs: normalizedBookings.filter(
          (item) => item.status === "completed"
        ).length,
      },
      services: normalizedServices,
      bookings: normalizedBookings,
      activities: deriveActivities(
        normalizedServices,
        normalizedBookings
      ),
      profile: buildTechnicianProfile(profileDocument, req.user),
    });
  })
);

app.patch(
  "/api/technician/profile",
  requireTechnician,
  asyncHandler(async (req, res) => {
    const allowedFields = [
      "name",
      "phone",
      "location",
      "area",
      "address",
      "bio",
      "specialties",
      "experience",
      "availability",
      "website",
      "image",
    ];

    const updateData = {};

    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        updateData[field] = req.body[field];
      }
    }

    // Keep the legacy `area` field in sync when the UI sends `location`.
    if (updateData.location !== undefined && updateData.area === undefined) {
      updateData.area = updateData.location;
    }

    updateData.updatedAt = new Date();

    await technicianProfiles.updateOne(
      getTechnicianProfileQuery(req.user.id),
      {
        $set: {
          technicianId: req.user.id,
          ...updateData,
        },
      },
      { upsert: true }
    );

    const profileDocument = await findTechnicianProfile(req.user.id);

    res.json({
      success: true,
      message: "Profile updated successfully",
      profile: buildTechnicianProfile(profileDocument, req.user),
    });
  })
);

// -------------------- TECHNICIAN SERVICES --------------------

app.post(
  "/api/technician/services",
  requireTechnician,
  asyncHandler(async (req, res) => {
    const validationError = validateService(req.body);

    if (validationError) {
      return res.status(400).json({
        success: false,
        message: validationError,
      });
    }

    const service = {
      title: String(req.body.title).trim(),
      category: String(req.body.category).trim(),
      description: String(req.body.description).trim(),
      price: Number(req.body.price),
      image: String(req.body.image).trim(),
      location: req.body.location || "",
      experience: req.body.experience || "",
      technicianId: req.user.id,
      technicianName: req.user.name,
      status: "pending",
      rejectionReason: "",
      views: 0,
      bookingCount: 0,
      submittedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await services.insertOne(service);

    res.status(201).json({
      success: true,
      message: "Service submitted for admin approval",
      service: normalizeService({
        ...service,
        _id: result.insertedId,
      }),
    });
  })
);

app.patch(
  "/api/technician/services/:id",
  requireTechnician,
  asyncHandler(async (req, res) => {
    const query = getServiceQuery(req.params.id);

    if (!query) {
      return res.status(400).json({
        success: false,
        message: "Invalid service ID",
      });
    }

    const service = await services.findOne({
      ...query,
      technicianId: { $in: idVariants(req.user.id) },
    });

    if (!service) {
      return res.status(404).json({
        success: false,
        message: "Service not found",
      });
    }

    const validationError = validateService(req.body);

    if (validationError) {
      return res.status(400).json({
        success: false,
        message: validationError,
      });
    }

    const updateData = {
      title: String(req.body.title).trim(),
      category: String(req.body.category).trim(),
      description: String(req.body.description).trim(),
      price: Number(req.body.price),
      image: String(req.body.image).trim(),
      location: req.body.location || "",
      experience: req.body.experience || "",
      status: "pending",
      rejectionReason: "",
      reviewedAt: null,
      reviewedBy: null,
      submittedAt: new Date(),
      updatedAt: new Date(),
    };

    await services.updateOne(query, {
      $set: updateData,
    });

    const updatedService = await services.findOne(query);

    res.json({
      success: true,
      message: "Service updated and submitted for approval",
      service: normalizeService(updatedService),
    });
  })
);

app.delete(
  "/api/technician/services/:id",
  requireTechnician,
  asyncHandler(async (req, res) => {
    const query = getServiceQuery(req.params.id);

    if (!query) {
      return res.status(400).json({
        success: false,
        message: "Invalid service ID",
      });
    }

    const result = await services.deleteOne({
      ...query,
      technicianId: { $in: idVariants(req.user.id) },
    });

    if (!result.deletedCount) {
      return res.status(404).json({
        success: false,
        message: "Service not found",
      });
    }

    res.json({
      success: true,
      message: "Service deleted successfully",
    });
  })
);

// -------------------- TECHNICIAN BOOKING STATUS --------------------

app.patch(
  "/api/technician/bookings/:id",
  requireTechnician,
  asyncHandler(async (req, res) => {
    const query = getBookingQuery(req.params.id);

    if (!query) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking ID",
      });
    }

    const booking = await bookings.findOne({
      ...query,
      technicianId: { $in: idVariants(req.user.id) },
    });

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    const currentStatus = normalizeStatus(booking.status);
    const nextStatus = normalizeStatus(req.body.status);

    if (!BOOKING_STATUSES.includes(nextStatus)) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking status",
      });
    }

    const allowed = BOOKING_TRANSITIONS[currentStatus] || [];

    if (!allowed.includes(nextStatus)) {
      return res.status(400).json({
        success: false,
        message: `Cannot change ${currentStatus} to ${nextStatus}`,
      });
    }

    const updateData = {
      status: nextStatus,
      updatedAt: new Date(),
    };

    const timestampFields = {
      accepted: "acceptedAt",
      rejected: "rejectedAt",
      in_progress: "startedAt",
      completed: "completedAt",
      cancelled: "cancelledAt",
    };

    if (timestampFields[nextStatus]) {
      updateData[timestampFields[nextStatus]] = new Date();
    }

    if (nextStatus === "completed") {
      const finalAmount = Number(req.body.finalAmount);

      // The dashboard completes jobs without entering an amount, so fall back
      // to the booking's agreed amount when one is not supplied.
      if (Number.isFinite(finalAmount) && finalAmount > 0) {
        updateData.finalAmount = finalAmount;
      } else if (booking.finalAmount != null) {
        updateData.finalAmount = Number(booking.finalAmount);
      } else if (booking.amount != null) {
        updateData.finalAmount = Number(booking.amount);
      }
    }

    await bookings.updateOne(query, {
      $set: updateData,
    });

    const updatedBooking = await bookings.findOne(query);

    res.json({
      success: true,
      message: "Booking status updated",
      booking: normalizeBooking(updatedBooking),
    });
  })
);

// -------------------- ADMIN DASHBOARD --------------------

app.get(
  "/api/admin",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const [
      allUsers,
      allServices,
      allBookings,
      allPayments,
    ] = await Promise.all([
      users.find({}).toArray(),
      services.find({}).sort({ createdAt: -1 }).toArray(),
      bookings.find({}).sort({ createdAt: -1 }).toArray(),
      payments.find({}).sort({ createdAt: -1 }).toArray(),
    ]);

    const technicians = allUsers.filter(
      (user) => getUserRole(user) === "technician"
    );

    res.json({
      success: true,
      stats: {
        totalUsers: allUsers.length,
        totalCustomers: allUsers.filter(
          (user) => getUserRole(user) === "customer"
        ).length,
        totalTechnicians: technicians.length,
        totalServices: allServices.length,
        pendingServices: allServices.filter(
          (service) => service.status === "pending"
        ).length,
        approvedServices: allServices.filter(
          (service) => service.status === "approved"
        ).length,
        totalBookings: allBookings.length,
        totalPayments: allPayments.length,
        totalRevenue: allPayments
          .filter((payment) => payment.status === "paid")
          .reduce(
            (total, payment) => total + Number(payment.amount || 0),
            0
          ),
      },
      users: allUsers.map((user) => ({
        ...getPublicUser(user),
        _id: user._id?.toString(),
        createdAt: user.createdAt,
      })),
      services: allServices.map(normalizeService),
      bookings: allBookings.map(normalizeBooking),
      payments: allPayments.map(serialize),
    });
  })
);

// -------------------- ADMIN SERVICE APPROVAL --------------------

app.patch(
  "/api/admin/services/:id",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const query = getServiceQuery(req.params.id);

    if (!query) {
      return res.status(400).json({
        success: false,
        message: "Invalid service ID",
      });
    }

    const action = String(req.body.action || "").toLowerCase();

    const status =
      action === "approve"
        ? "approved"
        : action === "reject"
          ? "rejected"
          : normalizeStatus(req.body.status);

    if (!["approved", "rejected"].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Status must be approved or rejected",
      });
    }

    const result = await services.updateOne(query, {
      $set: {
        status,
        rejectionReason: req.body.rejectionReason || "",
        adminNote:
          req.body.adminNote || req.body.rejectionReason || "",
        reviewedBy: req.user.id,
        reviewedAt: new Date(),
        updatedAt: new Date(),
      },
    });

    if (!result.matchedCount) {
      return res.status(404).json({
        success: false,
        message: "Service not found",
      });
    }

    const updatedService = await services.findOne(query);

    res.json({
      success: true,
      message: `Service ${status} successfully`,
      service: normalizeService(updatedService),
    });
  })
);

// -------------------- ADMIN USER ROLE UPDATE --------------------

app.patch(
  "/api/admin/users/:id",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const userId = req.params.id;

    const role = String(req.body.role || "").toLowerCase();

    if (!ROLES.includes(role)) {
      return res.status(400).json({
        success: false,
        message: "Invalid role",
      });
    }

    const user = await findUserById(userId);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const filter = user._id
      ? { _id: user._id }
      : { id: String(userId) };

    await users.updateOne(filter, {
      $set: {
        role,
        updatedAt: new Date(),
      },
    });

    const updatedUser = await findUserById(userId);

    res.json({
      success: true,
      message: "User role updated successfully",
      user: {
        ...getPublicUser(updatedUser || user),
        _id: (updatedUser || user)._id?.toString(),
        createdAt: (updatedUser || user).createdAt,
      },
    });
  })
);

// -------------------- ADMIN USER DELETE --------------------

app.delete(
  "/api/admin/users/:id",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const user = await findUserById(req.params.id);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    if (getUserId(user) === req.user.id) {
      return res.status(400).json({
        success: false,
        message: "You cannot delete your own admin account",
      });
    }

    const filter = user._id
      ? { _id: user._id }
      : { id: String(req.params.id) };

    await users.deleteOne(filter);

    res.json({
      success: true,
      message: "User deleted successfully",
    });
  })
);

// -------------------- ADMIN BOOKING UPDATE --------------------

app.patch(
  "/api/admin/bookings/:id",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const query = getBookingQuery(req.params.id);

    if (!query) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking ID",
      });
    }

    const status = normalizeStatus(req.body.status);

    if (!BOOKING_STATUSES.includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking status",
      });
    }

    const booking = await bookings.findOne(query);

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    const currentStatus = normalizeStatus(booking.status);
    const allowed = BOOKING_TRANSITIONS[currentStatus] || [];

    if (status !== currentStatus && !allowed.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot change ${currentStatus} to ${status}`,
      });
    }

    const updateData = {
      status,
      adminNote: req.body.adminNote || booking.adminNote || "",
      updatedAt: new Date(),
    };

    const timestampFields = {
      accepted: "acceptedAt",
      rejected: "rejectedAt",
      in_progress: "startedAt",
      completed: "completedAt",
      cancelled: "cancelledAt",
    };

    if (timestampFields[status]) {
      updateData[timestampFields[status]] = new Date();
    }

    if (status === "completed" && booking.finalAmount == null) {
      const finalAmount = Number(req.body.finalAmount);

      updateData.finalAmount =
        Number.isFinite(finalAmount) && finalAmount > 0
          ? finalAmount
          : Number(booking.amount || 0);
    }

    await bookings.updateOne(query, {
      $set: updateData,
    });

    const updatedBooking = await bookings.findOne(query);

    res.json({
      success: true,
      message: "Booking updated successfully",
      booking: normalizeBooking(updatedBooking),
    });
  })
);

// -------------------- STRIPE CHECKOUT --------------------

app.post(
  "/api/payments/create-checkout",
  requireCustomer,
  asyncHandler(async (req, res) => {
    if (!STRIPE_SECRET_KEY) {
      return res.status(500).json({
        success: false,
        message: "Stripe is not configured",
      });
    }

    const { bookingId } = req.body;

    const query = getBookingQuery(bookingId);

    if (!query) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking ID",
      });
    }

    const booking = await bookings.findOne({
      ...query,
      "customer.id": req.user.id,
    });

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    if (normalizeStatus(booking.status) !== "completed") {
      return res.status(400).json({
        success: false,
        message: "Payment is available after job completion",
      });
    }

    if (booking.paymentStatus === "paid") {
      return res.status(400).json({
        success: false,
        message: "This booking has already been paid",
      });
    }

    const amount = Number(
      booking.finalAmount ?? booking.amount
    );

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment amount",
      });
    }

    const stripeBody = new URLSearchParams();

    stripeBody.append(
      "mode",
      "payment"
    );

    stripeBody.append(
      "success_url",
      `${FRONTEND_URL}/payment/success?session_id={CHECKOUT_SESSION_ID}`
    );

    stripeBody.append(
      "cancel_url",
      `${FRONTEND_URL}/payment/cancel`
    );

    stripeBody.append(
      "customer_email",
      req.user.email
    );

    stripeBody.append(
      "line_items[0][quantity]",
      "1"
    );

    stripeBody.append(
      "line_items[0][price_data][currency]",
      STRIPE_CURRENCY
    );

    stripeBody.append(
      "line_items[0][price_data][unit_amount]",
      String(Math.round(amount * 100))
    );

    stripeBody.append(
      "line_items[0][price_data][product_data][name]",
      booking.serviceTitle || "FixMate Repair Service"
    );

    stripeBody.append(
      "metadata[bookingId]",
      booking._id.toString()
    );

    stripeBody.append(
      "metadata[customerId]",
      req.user.id
    );

    const stripeResponse = await fetch(
      "https://api.stripe.com/v1/checkout/sessions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: stripeBody,
      }
    );

    const stripeData = await stripeResponse.json();

    if (!stripeResponse.ok) {
      return res.status(400).json({
        success: false,
        message:
          stripeData?.error?.message ||
          "Stripe checkout creation failed",
      });
    }

    const payment = {
      bookingId: booking._id,
      customerId: req.user.id,
      serviceTitle: booking.serviceTitle || "",
      amount,
      currency: STRIPE_CURRENCY,
      stripeSessionId: stripeData.id,
      status: "pending",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    await payments.insertOne(payment);

    res.json({
      success: true,
      checkoutUrl: stripeData.url,
      sessionId: stripeData.id,
    });
  })
);

// -------------------- STRIPE SESSION STATUS --------------------

app.get(
  "/api/payments/session/:sessionId",
  requireCustomer,
  asyncHandler(async (req, res) => {
    if (!STRIPE_SECRET_KEY) {
      return res.status(500).json({
        success: false,
        message: "Stripe is not configured",
      });
    }

    const sessionId = req.params.sessionId;

    const stripeResponse = await fetch(
      `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
      {
        headers: {
          Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
        },
      }
    );

    const stripeData = await stripeResponse.json();

    if (!stripeResponse.ok) {
      return res.status(400).json({
        success: false,
        message:
          stripeData?.error?.message ||
          "Could not retrieve payment session",
      });
    }

    if (stripeData.metadata?.customerId !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: "You cannot access this payment",
      });
    }

    if (stripeData.payment_status === "paid") {
      const bookingId = stripeData.metadata?.bookingId;
      const bookingQuery = getBookingQuery(bookingId);

      if (bookingQuery) {
        await bookings.updateOne(
          {
            ...bookingQuery,
            "customer.id": req.user.id,
          },
          {
            $set: {
              paymentStatus: "paid",
              paidAt: new Date(),
              updatedAt: new Date(),
            },
          }
        );
      }

      await payments.updateOne(
        {
          stripeSessionId: sessionId,
          customerId: req.user.id,
        },
        {
          $set: {
            status: "paid",
            paidAt: new Date(),
            updatedAt: new Date(),
            paymentIntentId: stripeData.payment_intent || null,
          },
        }
      );
    }

    res.json({
      success: true,
      paymentStatus: stripeData.payment_status,
      status: stripeData.status,
    });
  })
);

// -------------------- ROOT --------------------

app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Welcome to FixMate API",
  });
});


// -------------------- COMMUNITY POSTS --------------------

// Create Post
app.post(
  "/api/community/posts",
  requireRole("customer", "technician", "admin"),
  asyncHandler(async (req, res) => {
    const { title, description, category, tags = [] } = req.body;

    if (
      !title?.trim() ||
      !description?.trim() ||
      !category?.trim()
    ) {
      return res.status(400).json({
        success: false,
        message: "Title, description and category are required",
      });
    }

    if (!Array.isArray(tags)) {
      return res.status(400).json({
        success: false,
        message: "Tags must be an array",
      });
    }

    const post = {
      userId: req.user.id,
      name: req.user.name,
      role: req.user.role,
      image: req.user.image || "",
      title: title.trim(),
      description: description.trim(),
      category: category.trim(),
      tags: tags.map((tag) => String(tag).trim()).filter(Boolean),
      likes: [],
      comments: [],
      createdAt: new Date(),
    };

    const result = await db
      .collection("communityPosts")
      .insertOne(post);

    res.status(201).json({
      success: true,
      message: "Post created successfully",
      post: serialize({
        ...post,
        _id: result.insertedId,
      }),
    });
  })
);

// Get All Posts
app.get(
  "/api/community/posts",
  asyncHandler(async (req, res) => {
    const posts = await db
      .collection("communityPosts")
      .find({})
      .sort({ createdAt: -1 })
      .toArray();

    res.json({
      success: true,
      posts: posts.map(serialize),
    });
  })
);


// React to Post (Like / Unlike)
app.post(
  "/api/community/posts/:id/react",
  requireRole("customer", "technician", "admin"),
  asyncHandler(async (req, res) => {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid post ID",
      });
    }

    const postsCollection = db.collection("communityPosts");

    const post = await postsCollection.findOne({
      _id: new ObjectId(id),
    });

    if (!post) {
      return res.status(404).json({
        success: false,
        message: "Post not found",
      });
    }

    const userId = String(req.user.id);

    const alreadyReacted = (post.likes || []).some(
      (like) => String(like.userId) === userId
    );

    const update = alreadyReacted
      ? {
          $pull: {
            likes: { userId },
          },
        }
      : {
          $addToSet: {
            likes: {
              userId,
              name: req.user.name,
              role: req.user.role,
              createdAt: new Date(),
            },
          },
        };

    await postsCollection.updateOne(
      { _id: new ObjectId(id) },
      update
    );

    const updatedPost = await postsCollection.findOne({
      _id: new ObjectId(id),
    });

    res.json({
      success: true,
      message: alreadyReacted ? "Reaction removed" : "Post liked",
      liked: !alreadyReacted,
      likes: updatedPost.likes || [],
    });
  })
);

// Add Comment to Post
app.post(
  "/api/community/posts/:id/comments",
  requireRole("customer", "technician", "admin"),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const text = String(req.body.text || "").trim();

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid post ID",
      });
    }

    if (!text) {
      return res.status(400).json({
        success: false,
        message: "Comment cannot be empty",
      });
    }

    const postsCollection = db.collection("communityPosts");

    const comment = {
      _id: new ObjectId(),
      userId: req.user.id,
      name: req.user.name,
      role: req.user.role,
      image: req.user.image || "",
      text,
      createdAt: new Date(),
    };

    const result = await postsCollection.updateOne(
      { _id: new ObjectId(id) },
      { $push: { comments: comment } }
    );

    if (!result.matchedCount) {
      return res.status(404).json({
        success: false,
        message: "Post not found",
      });
    }

    res.status(201).json({
      success: true,
      message: "Comment added successfully",
      comment: serialize(comment),
    });
  })
);

   


// Delete community post
app.delete(
  "/api/community/posts/:id",
  requireRole("customer", "technician", "admin"),
  asyncHandler(async (req, res) => {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid post ID",
      });
    }

    const postsCollection = db.collection("communityPosts");

    const post = await postsCollection.findOne({
      _id: new ObjectId(id),
    });

    if (!post) {
      return res.status(404).json({
        success: false,
        message: "Post not found",
      });
    }

    const isOwner =
      String(post.userId) === String(req.user.id);

    const isAdmin = req.user.role === "admin";

    if (!isOwner && !isAdmin) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to delete this post",
      });
    }

    await postsCollection.deleteOne({
      _id: new ObjectId(id),
    });

    res.json({
      success: true,
      message: "Post deleted successfully",
    });
  })
);




// -------------------- CONTACT MESSAGES --------------------

// Submit a message from the public contact form.
app.post(
  "/api/contact",
  asyncHandler(async (req, res) => {
    const name = String(req.body?.name || "").trim();
    const email = String(req.body?.email || "").trim();
    const subject = String(req.body?.subject || "").trim();
    const message = String(req.body?.message || "").trim();

    const errors = {};

    if (name.length < 2 || name.length > 80) {
      errors.name = "Name must be between 2 and 80 characters.";
    }

    if (!isValidEmail(email) || email.length > 120) {
      errors.email = "Please enter a valid email address.";
    }

    if (subject.length < 3 || subject.length > 120) {
      errors.subject = "Subject must be between 3 and 120 characters.";
    }

    if (message.length < 10 || message.length > 2000) {
      errors.message = "Message must be between 10 and 2000 characters.";
    }

    if (Object.keys(errors).length > 0) {
      return res.status(400).json({
        success: false,
        message: Object.values(errors)[0],
        errors,
      });
    }

    const contactMessage = {
      name,
      email,
      subject,
      message,
      status: "new",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await contactMessages.insertOne(contactMessage);

    res.status(201).json({
      success: true,
      message:
        "Thanks for reaching out! Our team will get back to you soon.",
      contactMessage: normalizeContactMessage({
        ...contactMessage,
        _id: result.insertedId,
      }),
    });
  })
);

// List every contact message for the admin dashboard.
app.get(
  "/api/contact",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const result = await contactMessages
      .find({})
      .sort({ createdAt: -1 })
      .toArray();

    res.json({
      success: true,
      messages: result.map(normalizeContactMessage),
    });
  })
);

// Delete a contact message (admin only).
app.delete(
  "/api/contact/:id",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const objectId = toId(req.params.id);

    if (!objectId) {
      return res.status(400).json({
        success: false,
        message: "Invalid message ID",
      });
    }

    const result = await contactMessages.deleteOne({
      _id: objectId,
    });

    if (!result.deletedCount) {
      return res.status(404).json({
        success: false,
        message: "Contact message not found",
      });
    }

    res.json({
      success: true,
      message: "Contact message deleted successfully",
    });
  })
);

// -------------------- 404 --------------------

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: `Route not found: ${req.method} ${req.originalUrl}`,
  });
});

// -------------------- ERROR HANDLER --------------------

app.use((error, req, res, next) => {
  console.error("API Error:", error);

  res.status(error.status || 500).json({
    success: false,
    message:
      error.status && error.status < 500
        ? getErrorMessage(error)
        : "Internal server error",
  });
});

// -------------------- SERVER START / VERCEL EXPORT --------------------
// Vercel imports this Express app as a serverless function.
// For local development, run the same file directly and listen on PORT.
if (!process.env.VERCEL) {
  connectDatabase()
    .then(() => {
      app.listen(PORT, () => {
        console.log(`FixMate server running on port ${PORT}`);
      });
    })
    .catch((error) => {
      console.error("Server startup failed:", error);
      process.exitCode = 1;
    });
}

export default app;