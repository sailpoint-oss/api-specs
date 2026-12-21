const fs = require('fs');
const path = require('path');

// Function to recursively delete "auth" key from an object and filter out non-2xx responses
const deleteAuthKey = (obj) => {
  for (const key in obj) {
    if (typeof obj[key] === 'object') {
      deleteAuthKey(obj[key]); // Recursive call for nested objects

      // Keep only responses with status codes in the 200-299 range
      if (key === 'response' && Array.isArray(obj[key])) {
        obj[key] = obj[key].filter(response => {
          return response.code >= 200 && response.code < 300;
        });
      }
    }
    if (key === 'auth') {
      delete obj[key];
    }
    if (key === 'disabled') {
      if (obj[key] === false) {
        obj[key] = true
      }
    }
  }
};

const args = process.argv;

// postman/collections/sailpoint-api-<name>.json and sailpoint-<name>-api.json use postman-script/variable-<name>.json
// (sailpoint-identity-security-api.json uses variable-sailpoint-identity-security.json)
const collectionName = path.basename(args[2], '.json').replace(/^sailpoint-api-|-api$/g, '');

// Read the JSON file
fs.readFile(args[2], 'utf8', (err, data) => {
  if (err) {
    console.error('Error reading the file:', err);
    return;
  }

  try {
    // Parse the JSON content
    const jsonObject = JSON.parse(data);

    // Delete all occurrences of the key "auth"
    deleteAuthKey(jsonObject);
    jsonObject.auth = JSON.parse(fs.readFileSync('postman-script/base-auth.json', 'utf8'));
    jsonObject.event = JSON.parse(fs.readFileSync('postman-script/pre-script.json', 'utf8'));
    // Collections without their own variable file (for example label-filtered ones) use the default.
    let variableFile = 'postman-script/variable-' + collectionName + '.json';
    if (!fs.existsSync(variableFile)) {
      variableFile = 'postman-script/variable-sailpoint-identity-security.json';
    }
    jsonObject.variable = JSON.parse(fs.readFileSync(variableFile, 'utf8'));

    // Write the modified JSON content back to the file
    fs.writeFile(args[2], JSON.stringify(jsonObject, null, 2), (writeErr) => {
      if (writeErr) {
        console.error('Error writing the file:', writeErr);
      } else {
        console.log('Auth keys deleted, non-2xx responses removed, and file updated successfully.');
      }
    });
  } catch (parseError) {
    console.error('Error parsing JSON:', parseError);
  }
});
