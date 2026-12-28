package com.scantomake.counterpart.ui

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.ContextCompat
import com.scantomake.counterpart.app.Media
import java.io.File

/**
 * Checks/requests `CAMERA` permission before launching [ActivityResultContracts.TakePicture].
 * Android throws `SecurityException` when launching `ACTION_IMAGE_CAPTURE` without runtime `CAMERA`
 * permission whenever `CAMERA` is declared in the manifest.
 */
@Composable
internal fun rememberCameraCapture(
    onError: (String) -> Unit,
    onCaptured: (File) -> Unit,
): () -> Unit {
    val context = LocalContext.current
    var pendingPath by rememberSaveable { mutableStateOf<String?>(null) }
    val latestError by rememberUpdatedState(onError)
    val latestCaptured by rememberUpdatedState(onCaptured)

    val take = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        val file = pendingPath?.let(::File)
        pendingPath = null
        if (ok && file != null && file.length() > 0) latestCaptured(file)
        else file?.delete()
    }

    fun launchCamera() {
        try {
            val (file, uri) = Media.newPhotoTarget(context)
            pendingPath = file.path
            take.launch(uri)
        } catch (_: Exception) {
            pendingPath?.let { File(it).delete() }
            pendingPath = null
            latestError("Camera unavailable. Choose a photo.")
        }
    }

    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (!granted) latestError("Allow camera access or choose a photo.")
        else launchCamera()
    }

    return {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            launchCamera()
        } else {
            permission.launch(Manifest.permission.CAMERA)
        }
    }
}
