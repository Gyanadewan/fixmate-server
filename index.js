
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { MongoClient, ObjectId } from "mongodb";

dotenv.config();

// ==========================================
// HELPER FUNCTIONS
// ==========================================

function toId(id) {
  if (!id || !ObjectId.isValid(id)) {
    return null;
  }

  return new ObjectId(id);
}

const paginate = (req) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(
    100,
    Math.max(1, parseInt(req.query.limit, 10) || 20)
  );

  return {
    page,
    limit,
    skip: (page - 1) * limit,
  };
};

// ==========================================
// AUTHENTICATION MIDDLEWARE
// ==========================================

// IMPORTANT:
// This version assumes the frontend sends:
// Authorization: Bearer <Better Auth session token>
//
// It also assumes Better Auth session and user collections
// are accessible from this MongoDB database.
// Verify the actual collection names and schema in your setup.

const verifyToken = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        error: "Unauthorized",
      });
    }

    const token = authHeader.split(" ")[1];

    if (!token) {
      return res.status(401).json({
        error: "Unauthorized",
      });
    }

    const session = await sessions.findOne({ token });

    if (!session) {
      return res.status(401).json({
        error: "Invalid session",
      });
    }

    if (
      session.expiresAt &&
      new Date(session.expiresAt) < new Date()
    ) {
      return res.status(401).json({
        error: "Session expired",
      });
    }

    // Better Auth session userId may be a string.
    // Support both string and ObjectId user IDs.

    const userId = session.userId;

    const user = await users.findOne({
      _id: toId(userId) || userId,
    });

    if (!user) {
      return res.status(401).json({
        error: "User not found",
      });
    }

    req.user = {
      ...user,
      id: user._id.toString(),
      role: user.role || "customer",
    };

    next();
  } catch (error) {
    console.log("Authentication Error:", error);

    res.status(500).json({
      error: "Internal server error",
    });
  }
};

// ==========================================
// ROLE MIDDLEWARE
// ==========================================

const verifyCustomer = (req, res, next) => {
  if (req.user.role !== "customer") {
    return res.status(403).json({
      error: "Forbidden",
    });
  }

  next();
};

const verifyTechnician = (req, res, next) => {
  if (req.user.role !== "technician") {
    return res.status(403).json({
      error: "Forbidden",
    });
  }

  next();
};

const verifyAdmin = (req, res, next) => {
  if (req.user.role !== "admin") {
    return res.status(403).json({
      error: "Forbidden",
    });
  }

  next();
};

// ==========================================
// VALIDATION MIDDLEWARE
// ==========================================

const validateService = (req, res, next) => {
  const {
    name,
    description,
    price,
    image,
    category,
  } = req.body || {};

  if (!name || !description || !image || !category) {
    return res.status(400).json({
      error: "All service fields are required",
    });
  }

  if (
    typeof price !== "number" ||
    !Number.isFinite(price) ||
    price <= 0
  ) {
    return res.status(400).json({
      error: "Price must be a positive number",
    });
  }

  next();
};

const validateBooking = (req, res, next) => {
  const {
    serviceId,
    date,
    address,
  } = req.body || {};

  if (!serviceId || !date || !address) {
    return res.status(400).json({
      error: "Service, date and address are required",
    });
  }

  next();
};

// ==========================================
// EXPRESS APP SETUP
// ==========================================

const app = express();

app.use(express.json());

const PORT = process.env.PORT || 5000;

const FRONTEND_URL =
  process.env.FRONTEND_URL || "http://localhost:3000";

// Optional Stripe configuration
const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY)
  : null;

// ==========================================
// CONSTANTS
// ==========================================

const ROLES = [
  "customer",
  "technician",
  "admin",
];

const BOOKING_STATUSES = [
  "pending",
  "accepted",
  "rejected",
  "in-progress",
  "completed",
  "cancelled",
];

const SERVICE_STATUSES = [
  "pending",
  "approved",
  "rejected",
];

// ==========================================
// MONGODB CONNECTION
// ==========================================

const client = new MongoClient(process.env.MONGODB_URI);

await client.connect();

const db = client.db(process.env.DB_NAME);

// IMPORTANT:
// Change collection names according to your actual
// Better Auth MongoDB adapter configuration.

const users = db.collection(
  process.env.USERS_COLLECTION || "user"
);

const sessions = db.collection(
  process.env.SESSIONS_COLLECTION || "session"
);

const services = db.collection("services");
const bookings = db.collection("bookings");
const payments = db.collection("payments");

console.log("MongoDB Connected Successfully");

// ==========================================
// GLOBAL MIDDLEWARE
// ==========================================

app.use(
  cors({
    origin: FRONTEND_URL,
    credentials: true,
  })
);

// ==========================================
// HEALTH CHECK
// ==========================================

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    message: "FixMate API is running",
  });
});

// ==========================================
// PUBLIC SERVICE APIs
// ==========================================

// Get all approved services

app.get("/api/services", async (req, res) => {
  try {
    const filter = {
      status: "approved",
    };

    if (req.query.category) {
      filter.category = req.query.category;
    }

    const { page, limit, skip } = paginate(req);

    const items = await services
      .find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .toArray();

    const total = await services.countDocuments(filter);

    res.json({
      services: items,
      total,
      page,
      limit,
    });
  } catch (error) {
    console.log(error);

    res.status(500).json({
      error: "Internal server error",
    });
  }
});

// Get single approved service

app.get("/api/services/:id", async (req, res) => {
  try {
    const id = toId(req.params.id);

    if (!id) {
      return res.status(400).json({
        error: "Invalid service ID",
      });
    }

    const service = await services.findOne({
      _id: id,
      status: "approved",
    });

    if (!service) {
      return res.status(404).json({
        error: "Service not found",
      });
    }

    res.json(service);
  } catch (error) {
    console.log(error);

    res.status(500).json({
      error: "Internal server error",
    });
  }
});

// ==========================================
// TECHNICIAN SERVICE APIs
// ==========================================

// Technician creates a service
// New service will remain pending until admin approval.

app.post(
  "/api/services",
  verifyToken,
  verifyTechnician,
  validateService,
  async (req, res) => {
    try {
      const {
        name,
        description,
        price,
        image,
        category,
      } = req.body;

      const now = new Date();

      const service = {
        name,
        description,
        price,
        image,
        category,

        technicianId: toId(req.user.id) || req.user.id,
        technicianName: req.user.name || "",
        technicianEmail: req.user.email || "",

        status: "pending",

        createdAt: now,
        updatedAt: now,
      };

      const result = await services.insertOne(service);

      res.status(201).json({
        message: "Service submitted for admin approval",
        service: {
          ...service,
          _id: result.insertedId,
        },
      });
    } catch (error) {
      console.log(error);

      res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// Technician gets own services

app.get(
  "/api/services/technician/me",
  verifyToken,
  verifyTechnician,
  async (req, res) => {
    try {
      const filter = {
        technicianId: toId(req.user.id) || req.user.id,
      };

      if (req.query.status) {
        if (!SERVICE_STATUSES.includes(req.query.status)) {
          return res.status(400).json({
            error: "Invalid service status",
          });
        }

        filter.status = req.query.status;
      }

      const { skip, limit } = paginate(req);

      const items = await services
        .find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray();

      res.json(items);
    } catch (error) {
      console.log(error);

      res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// Technician deletes own pending or rejected service

app.delete(
  "/api/services/:id",
  verifyToken,
  verifyTechnician,
  async (req, res) => {
    try {
      const id = toId(req.params.id);

      if (!id) {
        return res.status(400).json({
          error: "Invalid service ID",
        });
      }

      const result = await services.deleteOne({
        _id: id,
        technicianId: toId(req.user.id) || req.user.id,
        status: {
          $in: ["pending", "rejected"],
        },
      });

      if (!result.deletedCount) {
        return res.status(404).json({
          error: "Service not found or cannot be deleted",
        });
      }

      res.json({
        success: true,
        message: "Service deleted successfully",
      });
    } catch (error) {
      console.log(error);

      res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// ==========================================
// ADMIN SERVICE MANAGEMENT
// ==========================================

// Admin gets services for review

app.get(
  "/api/admin/services",
  verifyToken,
  verifyAdmin,
  async (req, res) => {
    try {
      const status = req.query.status || "pending";

      if (!SERVICE_STATUSES.includes(status)) {
        return res.status(400).json({
          error: "Invalid service status",
        });
      }

      const items = await services
        .find({ status })
        .sort({ createdAt: 1 })
        .toArray();

      res.json(items);
    } catch (error) {
      console.log(error);

      res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// Admin approves or rejects a service

app.patch(
  "/api/admin/services/:id/status",
  verifyToken,
  verifyAdmin,
  async (req, res) => {
    try {
      const id = toId(req.params.id);
      const { status } = req.body || {};

      if (!id) {
        return res.status(400).json({
          error: "Invalid service ID",
        });
      }

      if (!["approved", "rejected"].includes(status)) {
        return res.status(400).json({
          error: "Status must be approved or rejected",
        });
      }

      const updated = await services.findOneAndUpdate(
        {
          _id: id,
          status: "pending",
        },
        {
          $set: {
            status,
            reviewedBy: req.user.id,
            reviewedAt: new Date(), 
            updatedAt: new Date(),
          },
        },
        {
          returnDocument: "after",
        }
      );

      if (!updated) {
        return res.status(404).json({
          error: "Service not found or already reviewed",
        });
      }

      res.json({
        message: `Service ${status} successfully`,
        service: updated,
      });
    } catch (error) {
      console.log(error);

      res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// ==========================================
// CUSTOMER BOOKING APIs
// ==========================================

// Customer creates booking

app.post(
  "/api/bookings",
  verifyToken,
  verifyCustomer,
  validateBooking,
  async (req, res) => {
    try {
      const {
        serviceId,
        date,
        address,
        note,
      } = req.body;

      const id = toId(serviceId);

      if (!id) {
        return res.status(400).json({
          error: "Invalid service ID",
        });
      }

      const service = await services.findOne({
        _id: id,
        status: "approved",
      });

      if (!service) {
        return res.status(404).json({
          error: "Service not found or not approved",
        });
      }

      const now = new Date();

      const booking = {
        serviceId: service._id,

        serviceName: service.name,
        serviceImage: service.image,
        servicePrice: service.price,
        category: service.category,

        technicianId: service.technicianId,
        technicianName: service.technicianName,
        technicianEmail: service.technicianEmail,

        customerId: toId(req.user.id) || req.user.id,
        customerName: req.user.name || "",
        customerEmail: req.user.email || "",

        date,
        address,
        note: note || "",

        status: "pending",
        paymentStatus: "unpaid",

        createdAt: now,
        updatedAt: now,
      };

      const result = await bookings.insertOne(booking);

      res.status(201).json({
        message: "Booking created successfully",
        booking: {
          ...booking,
          _id: result.insertedId,
        },
      });
    } catch (error) {
      console.log(error);

      res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// Customer gets own bookings

app.get(
  "/api/bookings/me",
  verifyToken,
  verifyCustomer,
  async (req, res) => {
    try {
      const filter = {
        customerId: toId(req.user.id) || req.user.id,
      };

      const { skip, limit } = paginate(req);

      const items = await bookings
        .find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray();

      res.json(items);
    } catch (error) {
      console.log(error);

      res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// Customer gets single own booking

app.get(
  "/api/bookings/me/:id",
  verifyToken,
  verifyCustomer,
  async (req, res) => {
    try {
      const id = toId(req.params.id);

      if (!id) {
        return res.status(400).json({
          error: "Invalid booking ID",
        });
      }

      const booking = await bookings.findOne({
        _id: id,
        customerId: toId(req.user.id) || req.user.id,
      });

      if (!booking) {
        return res.status(404).json({
          error: "Booking not found",
        });
      }

      res.json(booking);
    } catch (error) {
      console.log(error);

      res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// Customer cancels own pending booking

app.patch(
  "/api/bookings/:id/cancel",
  verifyToken,
  verifyCustomer,
  async (req, res) => {
    try {
      const id = toId(req.params.id);

      if (!id) {
        return res.status(400).json({
          error: "Invalid booking ID",
        });
      }

      const updated = await bookings.findOneAndUpdate(
        {
          _id: id,
          customerId: toId(req.user.id) || req.user.id,
          status: "pending",
        },
        {
          $set: {
            status: "cancelled",
            updatedAt: new Date(),
          },
        },
        {
          returnDocument: "after",
        }
      );

      if (!updated) {
        return res.status(409).json({
          error: "Booking not found or cannot be cancelled",
        });
      }

      res.json({
        message: "Booking cancelled successfully",
        booking: updated,
      });
    } catch (error) {
      console.log(error);

      res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// ==========================================
// TECHNICIAN BOOKING APIs
// ==========================================

// Technician gets own booking requests

app.get(
  "/api/bookings/technician/me",
  verifyToken,
  verifyTechnician,
  async (req, res) => {
    try {
      const filter = {
        technicianId: toId(req.user.id) || req.user.id,
      };

      if (req.query.status) {
        if (!BOOKING_STATUSES.includes(req.query.status)) {
          return res.status(400).json({
            error: "Invalid booking status",
          });
        }

        filter.status = req.query.status;
      }

      const { skip, limit } = paginate(req);

      const items = await bookings
        .find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray();

      res.json(items);
    } catch (error) {
      console.log(error);

      res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// Technician accepts or rejects a booking

app.patch(
  "/api/bookings/:id/status",
  verifyToken,
  verifyTechnician,
  async (req, res) => {
    try {
      const id = toId(req.params.id);
      const { status } = req.body || {};

      if (!id) {
        return res.status(400).json({
          error: "Invalid booking ID",
        });
      }

      if (!["accepted", "rejected", "in-progress", "completed"].includes(status)) {
        return res.status(400).json({
          error: "Invalid booking status",
        });
      }

      const technicianId =
        toId(req.user.id) || req.user.id;

      const booking = await bookings.findOne({
        _id: id,
        technicianId,
      });

      if (!booking) {
        return res.status(404).json({
          error: "Booking not found",
        });
      }

      // EDIT: Only valid status transitions are allowed.

      const allowedTransitions = {
        pending: ["accepted", "rejected"],
        accepted: ["in-progress"],
        "in-progress": ["completed"],
      };

      if (
        !allowedTransitions[booking.status]?.includes(status)
      ) {
        return res.status(409).json({
          error: "Invalid booking status transition",
        });
      }

      const updated = await bookings.findOneAndUpdate(
        {
          _id: id,
          technicianId,
          status: booking.status,
        },
        {
          $set: {
            status,
            updatedAt: new Date(),
          },
        },
        {
          returnDocument: "after",
        }
      );

      if (!updated) {
        return res.status(409).json({
          error: "Booking status changed. Please retry.",
        });
      }

      res.json({
        message: "Booking status updated successfully",
        booking: updated,
      });
    } catch (error) {
      console.log(error);

      res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// ==========================================
// STRIPE PAYMENT APIs
// ==========================================

// Customer creates Stripe checkout session
// Service price must be stored in the smallest currency unit
// accepted by Stripe (for example, cents for USD).

app.post(
  "/api/payments/create-checkout",
  verifyToken,
  verifyCustomer,
  async (req, res) => {
    try {
      if (!stripe) {
        return res.status(503).json({
          error: "Stripe is not configured",
        });
      }

      const id = toId(req.body?.bookingId);

      if (!id) {
        return res.status(400).json({
          error: "Valid bookingId is required",
        });
      }

      const booking = await bookings.findOne({
        _id: id,
        customerId: toId(req.user.id) || req.user.id,
      });

      if (!booking) {
        return res.status(404).json({
          error: "Booking not found",
        });
      }

      if (booking.status !== "completed") {
        return res.status(400).json({
          error: "Booking is not ready for payment",
        });
      }

      if (booking.paymentStatus === "paid") {
        return res.status(400).json({
          error: "Booking is already paid",
        });
      }

      const currency = process.env.STRIPE_CURRENCY || "usd";

      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],

        line_items: [
          {
            price_data: {
              currency,
              product_data: {
                name: booking.serviceName,
              },
              unit_amount: booking.servicePrice,
            },
            quantity: 1,
          },
        ],

        mode: "payment",

        success_url:
          `${FRONTEND_URL}/dashboard/customer/bookings/${booking._id}?payment=success`,

        cancel_url:
          `${FRONTEND_URL}/dashboard/customer/bookings/${booking._id}?payment=cancelled`,

        metadata: {
          bookingId: booking._id.toString(),
        },
      });

      await payments.insertOne({
        bookingId: booking._id,
        customerId: booking.customerId,
        technicianId: booking.technicianId,
        amount: booking.servicePrice,
        currency,
        stripeSessionId: session.id,
        status: "pending",
        createdAt: new Date(),
      });

      await bookings.updateOne(
        { _id: booking._id },
        {
          $set: {
            stripeSessionId: session.id,
            updatedAt: new Date(),
          },
        }
      );

      res.json({
        sessionId: session.id,
        url: session.url,
      });
    } catch (error) {
      console.log(error);

      res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// Check payment session

app.get(
  "/api/payments/session/:sessionId",
  verifyToken,
  verifyCustomer,
  async (req, res) => {
    try {
      if (!stripe) {
        return res.status(503).json({
          error: "Stripe is not configured",
        });
      }

      const payment = await payments.findOne({
        stripeSessionId: req.params.sessionId,
        customerId: toId(req.user.id) || req.user.id,
      });

      if (!payment) {
        return res.status(404).json({
          error: "Payment not found",
        });
      }

      const session = await stripe.checkout.sessions.retrieve(
        payment.stripeSessionId
      );

      if (session.payment_status === "paid") {
        await payments.updateOne(
          { _id: payment._id },
          {
            $set: {
              status: "succeeded",
              updatedAt: new Date(),
            },
          }
        );

        await bookings.updateOne(
          { _id: payment.bookingId },
          {
            $set: {
              paymentStatus: "paid",
              paidAt: new Date(),
              updatedAt: new Date(),
            },
          }
        );
      }

      const booking = await bookings.findOne({
        _id: payment.bookingId,
      });

      res.json({
        sessionStatus: session.status,
        paymentStatus: session.payment_status,
        bookingPaymentStatus: booking?.paymentStatus || null,
      });
    } catch (error) {
      console.log(error);

      res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// ==========================================
// ADMIN USER MANAGEMENT
// ==========================================

// Admin gets all users

app.get(
  "/api/admin/users",
  verifyToken,
  verifyAdmin,
  async (req, res) => {
    try {
      const filter = {};

      const { page, limit, skip } = paginate(req);

      const items = await users
        .find(filter, {
          projection: {
            email: 1,
            name: 1,
            role: 1,
            image: 1,
            createdAt: 1,
          },
        })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray();

      const total = await users.countDocuments(filter);

      res.json({
        users: items,
        total,
        page,
        limit,
      });
    } catch (error) {
      console.log(error);

      res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// Admin changes user role

app.patch(
  "/api/admin/users/:id/role",
  verifyToken,
  verifyAdmin,
  async (req, res) => {
    try {
      const id = toId(req.params.id);
      const { role } = req.body || {};

      if (!id) {
        return res.status(400).json({
          error: "Invalid user ID",
        });
      }

      if (!ROLES.includes(role)) {
        return res.status(400).json({
          error: "Invalid role",
        });
      }

      const target = await users.findOne({
        _id: id,
      });

      if (!target) {
        return res.status(404).json({
          error: "User not found",
        });
      }

      // Prevent removing the last admin

      if (
        target.role === "admin" &&
        role !== "admin"
      ) {
        const adminCount = await users.countDocuments({
          role: "admin",
        });

        if (adminCount <= 1) {
          return res.status(409).json({
            error: "Cannot change the last admin",
          });
        }
      }

      await users.updateOne(
        { _id: id },
        {
          $set: {
            role,
            updatedAt: new Date(),
          },
        }
      );

      res.json({
        message: "User role updated successfully",
        id: id.toString(),
        role,
      });
    } catch (error) {
      console.log(error);

      res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// Admin deletes user

app.delete(
  "/api/admin/users/:id",
  verifyToken,
  verifyAdmin,
  async (req, res) => {
    try {
      const id = toId(req.params.id);

      if (!id) {
        return res.status(400).json({
          error: "Invalid user ID",
        });
      }

      if (id.toString() === req.user.id) {
        return res.status(409).json({
          error: "Cannot delete your own account",
        });
      }

      const target = await users.findOne({
        _id: id,
      });

      if (!target) {
        return res.status(404).json({
          error: "User not found",
        });
      }

      if (target.role === "admin") {
        const adminCount = await users.countDocuments({
          role: "admin",
        });

        if (adminCount <= 1) {
          return res.status(409).json({
            error: "Cannot delete the last admin",
          });
        }
      }

      // Delete related sessions to revoke access.
      // Confirm session userId format in your Better Auth setup.

      await sessions.deleteMany({
        userId: id.toString(),
      });

      await users.deleteOne({
        _id: id,
      });

      res.json({
        success: true,
        message: "User deleted successfully",
      });
    } catch (error) {
      console.log(error);

      res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// ==========================================
// SERVER START
// ==========================================
app.get("/", (req, res) => {
  res.send("FixMate API is running successfully!");
});

const server = app.listen(PORT, () => {
  console.log(`FixMate API listening on http://localhost:${PORT}`);
});

// ==========================================
// GRACEFUL SHUTDOWN
// ==========================================

const shutdown = async () => {
  console.log("Shutting down FixMate API...");

  server.close();

  await client.close();

  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
