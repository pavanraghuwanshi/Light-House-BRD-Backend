import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();

import { encrypt } from "../Utils/crypto.js";
import { PREK_ROLES } from "../Utils/prekConstants.js";

const mongoUri =
  process.env.MONGO_URI ||
  process.env.MONGO_URI_1 ||
  process.env.MONGO_URI_2 ||
  "mongodb://127.0.0.1:27017/lighthouse_db";

const seedSuperAdmin = async () => {
  try {
    const username = (process.argv[2] || process.env.SUPERADMIN_USERNAME || "central_admin").trim().toLowerCase();
    const password = (process.argv[3] || process.env.SUPERADMIN_PASSWORD || "Password@123").trim();
    const email = (process.argv[4] || process.env.SUPERADMIN_EMAIL || "central@lighthouse.com").trim().toLowerCase();
    const name = process.env.SUPERADMIN_NAME || "Central Safety Admin";

    console.log(`Connecting to MongoDB at: ${mongoUri.split("@").pop() || "local"}...`);
    await mongoose.connect(mongoUri, {
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 15000,
    });
    console.log("Database connection ready.");

    const encryptedPassword = encrypt(password);

    // Dynamic import to handle branch differences cleanly
    let UserModel = null;
    try {
      const userMod = await import("../Models/user.js");
      UserModel = userMod.default || userMod.User;
    } catch {
      // Ignore if user.js does not exist
    }

    let SuperAdminModel = null;
    try {
      const saMod = await import("../Models/superAdmin.js");
      SuperAdminModel = saMod.default || saMod.SuperAdmin;
    } catch {
      // Ignore if superAdmin.js does not exist
    }

    if (UserModel) {
      const existingUser = await UserModel.findOne({
        $or: [{ username }, { email }],
      });

      if (existingUser) {
        console.log(`User '${username}' already exists. Updating credentials...`);
        existingUser.username = username;
        existingUser.password = encryptedPassword;
        existingUser.email = email;
        existingUser.role = PREK_ROLES.CENTRAL;
        existingUser.isActive = true;
        existingUser.isLocked = false;
        existingUser.failedLoginAttempts = 0;
        existingUser.lockUntil = null;
        await existingUser.save();
        console.log(`✅ Central SuperAdmin user '${username}' updated successfully!`);
      } else {
        const newUser = new UserModel({
          name,
          username,
          email,
          password: encryptedPassword,
          role: PREK_ROLES.CENTRAL,
          isActive: true,
          failedLoginAttempts: 0,
          isLocked: false,
          lockUntil: null,
        });
        await newUser.save();
        console.log(`✅ Central SuperAdmin user '${username}' created successfully!`);
      }
    }

    if (SuperAdminModel) {
      const existingAdmin = await SuperAdminModel.findOne({ username });
      if (existingAdmin) {
        existingAdmin.password = encryptedPassword;
        existingAdmin.email = email;
        existingAdmin.role = "superAdmin";
        await existingAdmin.save();
        console.log(`✅ Legacy SuperAdmin '${username}' updated in superAdmin collection.`);
      } else {
        const newAdmin = new SuperAdminModel({
          username,
          email,
          password: encryptedPassword,
          role: "superAdmin",
        });
        await newAdmin.save();
        console.log(`✅ Legacy SuperAdmin '${username}' created in superAdmin collection.`);
      }
    }

    console.log(`\nAccount Details:`);
    console.log(`- Username: ${username}`);
    console.log(`- Password: ${password}`);
    console.log(`- Email:    ${email}`);
    console.log(`- Role:     ${PREK_ROLES.CENTRAL || "superAdmin"}\n`);
  } catch (error) {
    console.error("❌ Error seeding superadmin:", error.message || error);
    process.exitCode = 1;
  } finally {
    try {
      await mongoose.disconnect();
      console.log("Database connection closed.");
    } catch (closeErr) {
      console.error("Error closing connection:", closeErr);
    }
    process.exit(process.exitCode || 0);
  }
};

seedSuperAdmin();
