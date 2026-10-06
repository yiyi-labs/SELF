#pragma once
#include "vendor/json.hpp"
#include <memory>
#include <string>

namespace self {
// Optional metadata only. Never owns SDK/image handles or changes archive state.
class PortraitEvidenceWriter;
std::shared_ptr<PortraitEvidenceWriter> portraitEvidenceCurrent();
void portraitEvidenceBegin(const std::string& archiveDir, const std::string& captureId);
bool portraitEvidenceAppend(const std::shared_ptr<PortraitEvidenceWriter>& writer,
    const char* stream, nlohmann::json value);
std::string portraitEvidenceCapture(const std::shared_ptr<PortraitEvidenceWriter>& writer);
nlohmann::json portraitEvidenceStatus();
nlohmann::json portraitEvidenceGuide(const nlohmann::json& request);
void portraitEvidenceFlush();
nlohmann::json portraitCandidateIndex(const nlohmann::json& request);
}
